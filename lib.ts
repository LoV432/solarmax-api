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

  await safeFetch(DISCORD_WEBHOOK, options);
  console.log(JSON.stringify(options));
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

  await safeFetch(DISCORD_WEBHOOK, options);
  console.log(JSON.stringify(options));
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

  await safeFetch(DISCORD_HEALTH_WEBHOOK || DISCORD_WEBHOOK || '', options);
  console.log(JSON.stringify(options));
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
