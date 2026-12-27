import { readFile } from "node:fs/promises";
import http from "node:http";
import { DateTime } from "luxon";
import { getHealthCheck, getPlantCurve } from "./lib";
import type { LiveData } from "./telemetry";
import type { PlantDay, PlantPeriod } from "./types.d.ts";

const LIVE_MAX_AGE_MS = 9000; // The page asks every 10 seconds
const GRAPH_MAX_AGE_MS = 1000 * 60 * 2; // The website gets new data every 5 minutes
const DATE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

const FILES: { [path: string]: [file: string, type: string] } = {
  "/": ["web/index.html", "text/html"],
  "/app.js": ["web/app.js", "text/javascript"],
  "/style.css": ["web/style.css", "text/css"],
  "/uPlot.js": ["node_modules/uplot/dist/uPlot.iife.min.js", "text/javascript"],
  "/uPlot.css": ["node_modules/uplot/dist/uPlot.min.css", "text/css"],
};

type WithToken = (action: (token: string) => Promise<void>) => Promise<void>;

// The graphs of the website, kept for a bit so that several open dashboards
// don't each ask for them.
export class CloudGraphs {
  private plantId = "";
  private cache = new Map<string, { at: number; graph: Promise<object[]> }>();

  constructor(private withToken: WithToken) {}

  get(date: string): Promise<object[]> {
    for (const [key, { at }] of this.cache) {
      if (Date.now() - at > GRAPH_MAX_AGE_MS) {
        this.cache.delete(key);
      }
    }
    const cached = this.cache.get(date);
    if (cached) {
      return cached.graph;
    }
    const graph = this.load(date);
    this.cache.set(date, { at: Date.now(), graph });
    graph.catch(() => this.cache.delete(date));
    return graph;
  }

  private async load(date: string) {
    let graph: object[] | undefined;
    await this.withToken(async (token) => {
      // Same plant as the health check, the first one of the account
      this.plantId ||= (await getHealthCheck(token)).AllGroupList[0].AutoID;
      const curve = await getPlantCurve(token, this.plantId, date);
      graph = Array.isArray(curve) ? toEnergy(curve) : toPower(curve);
    });
    if (!graph) {
      throw new Error("The website did not return the graph");
    }
    return graph;
  }
}

function toPower(curve: PlantDay) {
  const readings = Object.values(curve ?? {})[0]?.data ?? [];
  return readings.map((reading) => {
    const [hours, minutes, seconds] = reading.inTime.split(":").map(Number);
    return {
      time: hours * 3600 + minutes * 60 + seconds,
      pv: Number(reading.Production),
      grid: Number(reading.powerGrid),
      load: Number(reading.Consumption),
      gen: Number(reading.genload),
      battery: Number(reading.powerBattery),
      soc: Number(reading.SOC),
    };
  });
}

function toEnergy(curve: PlantPeriod[]) {
  return curve.map((period) => ({
    period: period.day ?? period.month,
    production: period.Production,
    consumption: period.Consumption,
    toGrid: period.powerToGrid,
    fromGrid: period.powerFromGrid,
    gen: period.genload,
  }));
}

// Serves the dashboard. It only reads, there is nothing here that can change
// the inverter.
export function startDashboard(
  port: number,
  live: LiveData,
  graphs: CloudGraphs,
  timezone: string | undefined
) {
  const server = http.createServer(async (request, response) => {
    const send = (status: number, type: string, body: string | Buffer) => {
      response.writeHead(status, {
        "content-type": `${type}; charset=utf-8`,
        "cache-control": "no-cache",
      });
      response.end(body);
    };
    const sendJson = (value: unknown) =>
      send(200, "application/json", JSON.stringify(value));

    try {
      const url = new URL(request.url ?? "/", "http://dashboard");
      if (request.method !== "GET") {
        return send(405, "text/plain", "Method not allowed");
      }
      if (url.pathname === "/api/live") {
        return sendJson(await live.newerThan(LIVE_MAX_AGE_MS));
      }
      if (url.pathname === "/api/today") {
        const now = DateTime.now().setZone(timezone);
        return sendJson({ day: now.toISODate(), timezone: now.zoneName });
      }
      if (url.pathname === "/api/graph") {
        const date = url.searchParams.get("date") ?? "";
        if (!DATE.test(date)) {
          return send(400, "text/plain", "Invalid date");
        }
        return sendJson(await graphs.get(date));
      }
      const file = FILES[url.pathname];
      if (!file) {
        return send(404, "text/plain", "Not found");
      }
      return send(200, file[1], await readFile(new URL(file[0], import.meta.url)));
    } catch (error) {
      console.error(
        "Dashboard request failed:",
        error instanceof Error ? error.message : error
      );
      send(502, "text/plain", "Something went wrong");
    }
  });
  server.on("error", (error) => {
    console.error("Dashboard failed:", error.message);
  });
  server.listen(port, () => console.log(`Dashboard is ready on port ${port}`));
}
