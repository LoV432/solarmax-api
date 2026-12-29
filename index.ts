import { DateTime } from "luxon";
import {
  getToken,
  getLogs,
  getBatteryPercent,
  getHealthCheck,
  discordBatteryMessage,
  discordLogsMessage,
  convertToUTC,
  discordHealthCheckMessage,
} from "./lib";
import { ModbusConnection, ModbusReader, codesForBits } from "./modbus";
import { startAppBridge } from "./appBridge";
import { FaultMapper } from "./faultMapping";
import { CloudGraphs, startDashboard } from "./dashboard";
import { LiveData } from "./telemetry";
import dotenv from "dotenv";
dotenv.config();
const { TIMEZONE, MODBUS_HOST, USERNAME, PASSWORD, GOODSID } = process.env;
const SOURCE = process.env.SOURCE || "cloud";
const MODBUS_PORT = Number(process.env.MODBUS_PORT || 502);
const MODBUS_UNIT_ID = Number(process.env.MODBUS_UNIT_ID || 1);
const POLL_SECONDS = Number(process.env.POLL_SECONDS || 30);

const MODBUS_KEEP_OPEN = process.env.MODBUS_KEEP_OPEN === "true";
// Seconds without Modbus before and after every upload to the website
const CLOUD_PAUSE_BEFORE = Number(process.env.CLOUD_PAUSE_BEFORE || 45);
const CLOUD_PAUSE_AFTER = Number(process.env.CLOUD_PAUSE_AFTER || 20);
const APP_BRIDGE = process.env.APP_BRIDGE === "true";
const APP_ALLOW_WRITES = process.env.APP_ALLOW_WRITES === "true";
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT || 0);
const FAULT_MAPPING_LOG =
  process.env.FAULT_MAPPING_LOG || "data/fault-mapping.jsonl";

const TOKEN_MAX_AGE_MS = 1000 * 60 * 60 * 6;
const TOKEN_MIN_AGE_MS = 1000 * 60 * 5;
const CLOUD_CHECK_MS = 1000 * 60 * 5;
const FAULT_CONFIRM_MS = 2000;
const MAX_RETRY_MS = 1000 * 60;
const UNREACHABLE_AFTER_MS = 1000 * 60 * 4; // Includes a pause for an upload

let globals = {
  lastLogDate: DateTime.now().toUTC(),
  // The gap between dropAt and riseAt stops repeated alerts when the battery
  // hovers around a threshold. 45 warns right away when dropping.
  batteryThresholds: [
    { level: 45, dropAt: 44, riseAt: 48 },
    { level: 65, dropAt: 62, riseAt: 65 },
    { level: 85, dropAt: 82, riseAt: 85 },
    { level: 95, dropAt: 92, riseAt: 95 },
  ],
  // Thresholds the battery is above, null until the first reading
  batteryAbove: null as Set<number> | null,
  lastHealthCheckStatus: true,
};

async function main() {
  if (SOURCE === "cloud") {
    await runCloud();
  } else if (SOURCE === "modbus") {
    await runModbus();
  } else {
    throw new Error(`Unknown SOURCE "${SOURCE}", use "cloud" or "modbus"`);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const session = { token: "", date: 0 };

async function withToken(action: (token: string) => Promise<void>) {
  try {
    if (Date.now() - session.date > TOKEN_MAX_AGE_MS) {
      session.token = await getToken();
      session.date = Date.now();
    }
    await action(session.token);
  } catch (error) {
    console.error(error);
    // The token might have expired, so login again on the next try. The minimum
    // age avoids a login every minute when the cloud itself is having issues.
    if (Date.now() - session.date > TOKEN_MIN_AGE_MS) {
      session.date = 0;
    }
  }
}

async function runCloud() {
  while (true) {
    await withToken(execHealthCheck);
    await withToken(execLogs);
    await withToken(execBattery);
    await sleep(1000 * 60);
  }
}

// Runs next to the Modbus loop. Logs which bit belongs to which error code and
// sends the alerts that Modbus can't see yet.
async function runFaultMapping(mapper: FaultMapper) {
  let lastCheck = 0;
  while (true) {
    if (mapper.isSearching() || Date.now() - lastCheck >= CLOUD_CHECK_MS) {
      lastCheck = Date.now();
      await withToken(async (token) => {
        for (const { log, date } of await getNewLogs(token)) {
          const needsAlert = await mapper.addCloudEvent(
            Number(log.ErrorCode),
            log.status !== "1",
            date.toMillis()
          );
          if (needsAlert) {
            await discordLogsMessage(log.ErrorCode, log.status, log.Time);
            await sleep(3000);
          }
        }
      });
    }
    await mapper.reportUnmatched();
    await sleep(1000 * 60);
  }
}

async function runModbus() {
  if (!MODBUS_HOST) {
    throw new Error("MODBUS_HOST is required when SOURCE is modbus");
  }
  if (!(POLL_SECONDS >= 5)) {
    throw new Error("POLL_SECONDS must be 5 or more");
  }
  if (
    !(CLOUD_PAUSE_BEFORE >= 0 && CLOUD_PAUSE_AFTER >= 0) ||
    CLOUD_PAUSE_BEFORE + CLOUD_PAUSE_AFTER > 240
  ) {
    throw new Error("The cloud pause must be 0 to 240 seconds in total");
  }
  const connection = new ModbusConnection(
    MODBUS_HOST,
    MODBUS_PORT,
    MODBUS_UNIT_ID,
    MODBUS_KEEP_OPEN
  );
  const reader = new ModbusReader(
    connection,
    CLOUD_PAUSE_BEFORE * 1000,
    CLOUD_PAUSE_AFTER * 1000
  );
  if (APP_BRIDGE) {
    startAppBridge(connection, APP_ALLOW_WRITES);
  }
  if (DASHBOARD_PORT) {
    startDashboard(
      DASHBOARD_PORT,
      new LiveData(reader),
      new CloudGraphs(withToken),
      TIMEZONE
    );
  }
  const mapper = new FaultMapper(FAULT_MAPPING_LOG);
  if (USERNAME && PASSWORD && GOODSID) {
    runFaultMapping(mapper);
  } else {
    console.log("No cloud login set, fault mapping is off");
  }
  let lastBits: Set<string> | null = null;
  let lastSuccess = Date.now();
  let failures = 0;
  console.log(
    `Reading from ${MODBUS_HOST} every ${POLL_SECONDS} seconds,`,
    MODBUS_KEEP_OPEN
      ? "keeping the connection open"
      : "closing the connection after every read"
  );

  while (true) {
    try {
      let state = await reader.readState();
      if (lastBits === null) {
        // Faults that are already active on startup are not new.
        lastBits = state.bits;
        console.log("Connected", { soc: state.soc, bits: [...lastBits] });
      } else if (changes(lastBits, state.bits).length > 0) {
        // Read again and only trust the changes that are in both reads.
        const firstChanges = changes(lastBits, state.bits);
        await sleep(FAULT_CONFIRM_MS);
        state = await reader.readState();
        const before = codesForBits(lastBits);
        for (const bit of changes(lastBits, state.bits)) {
          if (!firstChanges.includes(bit)) {
            continue;
          }
          const isActive = state.bits.has(bit);
          isActive ? lastBits.add(bit) : lastBits.delete(bit);
          mapper.addChange(bit, isActive);
        }
        const after = codesForBits(lastBits);
        for (const code of changes(before, after)) {
          await discordLogsMessage(
            String(code),
            after.has(code) ? "0" : "1",
            DateTime.now().setZone(TIMEZONE).toFormat("yyyy-MM-dd HH:mm:ss")
          );
          // Same delay as execLogs to keep the messages in order.
          await sleep(3000);
        }
      }
      if (state.soc !== null) {
        await handleBattery(state.soc);
      }
      failures = 0;
      lastSuccess = Date.now();
      await updateHealth(true);
    } catch (error) {
      failures++;
      console.error(
        "Modbus read failed:",
        error instanceof Error ? error.message : error
      );
      if (Date.now() - lastSuccess > UNREACHABLE_AFTER_MS) {
        await updateHealth(false);
      }
    }
    const delay = POLL_SECONDS * 1000 * 2 ** Math.min(failures, 5);
    await sleep(
      failures ? Math.min(delay, Math.max(MAX_RETRY_MS, POLL_SECONDS * 1000)) : delay
    );
  }
}

function changes<T>(before: Set<T>, after: Set<T>) {
  return [
    ...[...after].filter((item) => !before.has(item)),
    ...[...before].filter((item) => !after.has(item)),
  ];
}

// Oldest first, only the ones that were not returned before
async function getNewLogs(token: string) {
  const logs = await getLogs(token);
  if (!logs.infoerror?.length) {
    return [];
  }
  const newLogs = logs.infoerror.toReversed().flatMap((log) => {
    const date = convertToUTC(log.Time);
    return date && date > globals.lastLogDate ? [{ log, date }] : [];
  });
  globals.lastLogDate =
    convertToUTC(logs.infoerror[0].Time) ?? DateTime.now().toUTC();
  return newLogs;
}

async function execLogs(token: string) {
  for (const { log } of await getNewLogs(token)) {
    await discordLogsMessage(log.ErrorCode, log.status, log.Time);
    // Wait for 3 seconds before sending another message.
    // The messages currently are sent out of order.
    // This might fix it.
    await sleep(3000);
  }
}

async function execBattery(token: string) {
  const { SOC } = await getBatteryPercent(token);
  await handleBattery(Number(SOC));
}

async function handleBattery(currentSOC: number) {
  if (!(currentSOC >= 0)) {
    return;
  }
  const thresholds = globals.batteryThresholds;
  if (globals.batteryAbove === null) {
    globals.batteryAbove = new Set(
      thresholds.map(({ level }) => level).filter((level) => currentSOC >= level)
    );
    return;
  }

  const above = globals.batteryAbove;
  for (const { level, riseAt } of thresholds) {
    if (!above.has(level) && currentSOC >= riseAt) {
      above.add(level);
      await discordBatteryMessage(currentSOC, level, "1");
    }
  }
  for (const { level, dropAt } of [...thresholds].reverse()) {
    if (above.has(level) && currentSOC <= dropAt) {
      above.delete(level);
      await discordBatteryMessage(currentSOC, level, "0");
    }
  }
}

async function execHealthCheck(token: string) {
  const healthCheckData = await getHealthCheck(token);
  const isFailedCheck = healthCheckData["AllGroupList"].length === 0
  if (isFailedCheck) {
    return;
  }
  const lastUpdated = DateTime.fromFormat(
    // TODO: This is hardcoded to select first solar in the group. Make it more dynamic?
    healthCheckData["AllGroupList"][0].LastUpdate,
    "yyyy-MM-dd HH:mm:ss",
    { zone: TIMEZONE }
  );
  const minutesSinceUpdate = DateTime.now().diff(lastUpdated, "minutes").minutes;
  const currentHealthCheckStatus = minutesSinceUpdate < 20;
  await updateHealth(currentHealthCheckStatus);
}

async function updateHealth(currentHealthCheckStatus: boolean) {
  if (currentHealthCheckStatus === globals.lastHealthCheckStatus) {
    return;
  }
  globals.lastHealthCheckStatus = currentHealthCheckStatus;
  await discordHealthCheckMessage(currentHealthCheckStatus ? "🟢 Solar Wifi Connected" : "🔴 Solar Wifi Disconnected");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
