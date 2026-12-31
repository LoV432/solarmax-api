import getSignKey from "./sign";
import { DateTime } from "luxon";
import { errorCodes } from "./errorCodes";
import type {
  Logs,
  Battery,
  HealthCheck,
  PlantDay,
  PlantPeriod,
} from "./types.d.ts";
import dotenv from "dotenv";
dotenv.config();
const {
  USERNAME,
  PASSWORD,
  GOODSTYPEID,
  GOODSID,
  MEMBERAUTOID,
  TIMEZONE,
  DISCORD_WEBHOOK,
  DISCORD_HEALTH_WEBHOOK
} = process.env;

const SKIPPED_ERROR_CODES = ["1", "4"];

export async function discordBatteryMessage(
  currentSOC: number,
  thresholdSOC: number,
  status: string
) {
  if (!DISCORD_WEBHOOK) {
    console.log("No discord webhook set");
    return;
  }
  let errorMessage = "";
  if (status === "1") {
    errorMessage = `🔋 Battery reached back to ${thresholdSOC}%`;
  } else {
    errorMessage = `🪫 Battery dropped below ${thresholdSOC}%`;
  }

  const options = {
    method: "POST",
    body: `${errorMessage}\n\n     Current Battery SOC: ${currentSOC}%`,
    headers: {
      Title: `SolarMax - Battery Update`,
      Priority: "default",
    },
  };

  sendAlert(DISCORD_WEBHOOK, options);
}

export async function discordLogsMessage(
  errorCode: string,
  status: string,
  timestamp: string
) {
  if (!DISCORD_WEBHOOK) {
    console.log("No discord webhook set");
    return;
  }
  if (SKIPPED_ERROR_CODES.includes(errorCode)) {
    console.log("Skipping error code", { errorCode, status, timestamp });
    return;
  }
  const time = DateTime.fromFormat(timestamp, "yyyy-MM-dd HH:mm:ss", {
    zone: TIMEZONE,
  }).toLocaleString(DateTime.DATETIME_MED);
  let errorMessage = "";
  switch (errorCode) {
    case "2":
      errorMessage =
        status === "1"
          ? "⚡️✅ Grid power outage ended"
          : "⚡️❌ Grid power outage started - Everything is on UPS now";
      break;

    case "50":
      errorMessage =
        status === "1"
          ? "🔋 Battery is now alive"
          : "🪫 Low battery - Everything is on grid now";
      break;

    default:
      errorMessage =
        status === "1"
          ? `${errorCodes[parseInt(errorCode) as keyof typeof errorCodes]} inactive`
          : `${errorCodes[parseInt(errorCode) as keyof typeof errorCodes]} active`;
      break;
  }

  const options = {
    method: "POST",
    body: `${errorMessage}\n\n     Time: ${time}`,
    headers: {
      Title: `SolarMax - Notification`,
      Priority: errorCode === "2" ? "high" : "default",
    },
  };

  sendAlert(DISCORD_WEBHOOK, options);
}

export async function getToken() {
  let body = {
    sign: getSignKey({
      MemberID: USERNAME,
      Password: PASSWORD,
      remember: true,
      type: 1,
    }),
    MemberID: USERNAME,
    Password: PASSWORD,
    remember: true,
    type: 1,
  };

  const request = await safeFetch(
    "https://www.cloudinverter.net/dist/server/api/CodeIgniter/index.php/Senergytec/web/v2/Inverterapi/UserLogin",
    {
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      method: "POST",
    }
  );
  if (!request.success) {
    throw new Error("Cloud login failed");
  }
  const requestBody = (await request.response.json()) as { token: string };
  if (!requestBody.token) {
    throw new Error("Cloud login failed");
  }
  return requestBody.token;
}

export async function getLogs(token: string) {
  const date = DateTime.utc().setZone(TIMEZONE).toFormat("yyyy-MM-dd");
  const body = {
    sign: getSignKey({
      MemberID: USERNAME,
      GoodsID: GOODSID,
      selectType: 2,
      SDate: date,
      EDate: date,
    }),
    MemberID: USERNAME,
    GoodsID: GOODSID,
    selectType: 2,
    SDate: date,
    EDate: date,
  };

  const fetchBody = {
    headers: {
      authorization: token,
      "content-type": "application/json",
      Cookie: `timezone=${TIMEZONE}`,
    },
    body: JSON.stringify(body),
    method: "POST",
  };
  const request = await safeFetch(
    "https://www.cloudinverter.net/dist/server/api/CodeIgniter/index.php/Senergytec/web/v2/Inverterapi/logsearch",
    fetchBody
  );
  if (!request.success) {
    throw new Error("Failed to get logs");
  }
  const requestBody = (await request.response.json()) as Logs;
  //console.log(requestBody);
  return requestBody;
}

export async function getBatteryPercent(token: string) {
  const body = {
    sign: getSignKey({
      GoodsTypeId: Number(GOODSTYPEID),
      GoodsID: GOODSID,
    }),
    GoodsTypeId: Number(GOODSTYPEID),
    GoodsID: GOODSID,
  };

  const fetchBody = {
    headers: {
      authorization: token,
      "content-type": "application/json",
      Cookie: `timezone=${TIMEZONE}`,
    },
    body: JSON.stringify(body),
    method: "POST",
  };
  const request = await safeFetch(
    "https://www.cloudinverter.net/dist/server/api/CodeIgniter/index.php/Senergytec/web/v2/Inverterapi/getHybridFlowgraph",
    fetchBody
  );
  if (!request.success) {
    throw new Error("Failed to get battery percent");
  }
  const requestBody = (await request.response.json()) as Battery;
  //console.log(requestBody);
  return requestBody;
}

export async function getHealthCheck(token: string) {
  const body = {
    sign: getSignKey({
      MemberAutoID: MEMBERAUTOID,
      inputValue: "",
    }),
    MemberAutoID: MEMBERAUTOID,
    inputValue: "",
  };

  const fetchBody = {
    headers: {
      authorization: token,
      "content-type": "application/json",
      Cookie: `timezone=${TIMEZONE}`,
    },
    body: JSON.stringify(body),
    method: "POST",
  };
  const request = await safeFetch(
    "https://www.cloudinverter.net/dist/server/api/CodeIgniter/index.php/Senergytec/web/v2/Inverterapi/GroupList",
    fetchBody
  );
  if (!request.success) {
    throw new Error("Failed to get health check");
  }
  const requestBody = (await request.response.json()) as HealthCheck;
  //console.log(requestBody);
  return requestBody;
}

// The website's graph data. The date is a day, a month ("2026-12") or a year.
export async function getPlantCurve(
  token: string,
  plantId: string,
  date: string
) {
  const request = await safeFetch(
    "https://www.cloudinverter.net/dist/server/api/CodeIgniter/index.php/Senergytec/web/v2/Inverterapi/groupAreaCurve",
    {
      headers: {
        authorization: token,
        "content-type": "application/json",
        Cookie: `timezone=${TIMEZONE}`,
      },
      body: JSON.stringify({
        sign: getSignKey({ groupID: plantId, date }),
        groupID: plantId,
        date,
      }),
      method: "POST",
    }
  );
  if (!request.success) {
    throw new Error("Failed to get the plant curve");
  }
  return (await request.response.json()) as PlantDay | PlantPeriod[];
}

export async function discordHealthCheckMessage(status: string) {
  if (!DISCORD_HEALTH_WEBHOOK && !DISCORD_WEBHOOK) {
    console.log("No discord webhook set");
    return;
  }
  const options = {
    method: "POST",
    body: `${status}`,
    headers: {
      Title: `SolarMax - Health Check`,
      Priority: "default",
    },
  };

  sendAlert(DISCORD_HEALTH_WEBHOOK || DISCORD_WEBHOOK || '', options);
}

export function convertToUTC(dateTimeString: string) {
  const dateTimeInZone = DateTime.fromFormat(
    dateTimeString,
    "yyyy-MM-dd HH:mm:ss",
    { zone: TIMEZONE }
  );

  // Convert to UTC
  const utcDateTime = dateTimeInZone.toUTC();
  if (!utcDateTime.isValid) {
    console.log("Invalid date-time:", dateTimeString);
    return null;
  }
  return utcDateTime;
}

const ALERT_TIMEOUT_MS = 1000 * 15;
const ALERT_RETRY_MS = [5, 15, 30, 60].map((seconds) => seconds * 1000);
const ALERT_GIVE_UP_MS = 1000 * 60 * 60 * 12;
// Alerts sent right after each other can arrive in the wrong order.
const ALERT_GAP_MS = 3000;

// Asked after a failed alert, to tell a dead connection from a problem with the
// notification service. The first one works without DNS.
const CONNECTIVITY_CHECKS = {
  "1.1.1.1": "https://1.1.1.1/cdn-cgi/trace",
  "google.com": "https://www.google.com/generate_204",
};
const CONNECTIVITY_TIMEOUT_MS = 1000 * 5;

const alertQueues = new Map<string, Promise<void>>();

// Sends alerts one by one and in order. A failed one is tried again until it
// arrives, without holding up the caller.
function sendAlert(url: string, options: RequestInit) {
  const previous = alertQueues.get(url) ?? Promise.resolve();
  const createdAt = Date.now();
  alertQueues.set(
    url,
    previous.then(async () => {
      await deliverAlert(url, options, createdAt);
      await sleep(ALERT_GAP_MS);
    })
  );
}

async function deliverAlert(
  url: string,
  options: RequestInit,
  createdAt: number
) {
  for (let attempt = 0; ; attempt++) {
    let problem: string;
    let canRetry = true;
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.ok) {
        console.log("Alert sent", JSON.stringify(options));
        return;
      }
      problem = `${response.status} ${response.statusText}`;
      canRetry = response.status >= 500 || [408, 429].includes(response.status);
    } catch (error) {
      problem = describeError(error);
    }
    if (!canRetry || Date.now() - createdAt > ALERT_GIVE_UP_MS) {
      console.error("Alert not sent:", problem, JSON.stringify(options));
      return;
    }
    const wait = ALERT_RETRY_MS[Math.min(attempt, ALERT_RETRY_MS.length - 1)];
    console.error(`Alert failed, next try in ${wait / 1000}s:`, problem);
    await Promise.all([logConnectivity(), sleep(wait)]);
  }
}

async function logConnectivity() {
  const results = await Promise.all(
    Object.entries(CONNECTIVITY_CHECKS).map(async ([name, url]) => {
      const startedAt = Date.now();
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(CONNECTIVITY_TIMEOUT_MS),
        });
        await response.body?.cancel();
        return `${name} ok (${Date.now() - startedAt} ms)`;
      } catch (error) {
        return `${name} failed (${describeError(error)})`;
      }
    })
  );
  console.log("Alert connectivity check:", results.join(", "));
}

function describeError(error: unknown) {
  const { message, cause } = error as Error;
  return cause instanceof Error ? cause.message || cause.name : message;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function safeFetch(url: string, options: RequestInit) {
  try {
    const response = await fetch(url, options);
    if (!response.ok) {
      console.error(response.statusText);
      return { success: false as const, error: response.statusText };
    }
    return { success: true as const, response };
  } catch (error) {
    console.error(error);
    return { success: false as const, error: error };
  }
}
