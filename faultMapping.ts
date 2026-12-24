import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { errorCodes } from "./errorCodes";
import { codeForBit } from "./modbus";

// Works out which Modbus bit belongs to which cloud error code by comparing
// what changed on the inverter with what the cloud logged around that time.
// Results are only written to a log file, the mapping in modbus.ts is never
// changed automatically.
const MINUTE = 1000 * 60;
const MATCH_WINDOW_MS = 10 * MINUTE;
const SEARCH_MS = 30 * MINUTE;
const UNMATCHED_AFTER_MS = 60 * MINUTE;
const KEEP_MS = 24 * 60 * MINUTE;
const NOISY_AFTER = 20;

// Both known fault lists agree on these. The others are still checked against
// the cloud, which also sends the alert if Modbus did not see the fault.
const isTrusted = (code: number) => code < 32 || (code >= 48 && code <= 51);

type BitChange = {
  bit: string;
  active: boolean;
  time: number;
  matched: boolean;
  reported: boolean;
};

export class FaultMapper {
  private changes: BitChange[] = [];
  private unmatchedCount = new Map<string, number>();

  constructor(private file: string) {}

  addChange(bit: string, active: boolean, time = Date.now()) {
    if (this.isNoisy(bit)) {
      return;
    }
    this.changes.push({ bit, active, time, matched: false, reported: false });
  }

  // True while a bit we are not sure about is waiting for its cloud event.
  isSearching(now = Date.now()) {
    return this.changes.some((change) => {
      const code = codeForBit(change.bit);
      const isSure = code !== undefined && isTrusted(code);
      return !change.matched && !isSure && now - change.time < SEARCH_MS;
    });
  }

  // Returns true if Modbus could not have sent this alert, so the cloud should.
  async addCloudEvent(code: number, active: boolean, time: number) {
    const candidates = this.changes.filter(
      (change) =>
        change.active === active &&
        Math.abs(change.time - time) <= MATCH_WINDOW_MS
    );
    for (const change of candidates) {
      change.matched = true;
    }
    const expected = candidates.some(({ bit }) => codeForBit(bit) === code);
    await this.write({
      result: expected
        ? "confirmed"
        : candidates.length > 0
          ? "possible match"
          : "not seen on modbus",
      cloudCode: code,
      cloudName: errorCodes[code as keyof typeof errorCodes] ?? "Unknown",
      active,
      cloudTime: new Date(time).toISOString(),
      modbusBits: candidates.map(({ bit, time }) => ({
        bit,
        currentCode: codeForBit(bit) ?? null,
        time: new Date(time).toISOString(),
      })),
    });
    return !isTrusted(code) && !expected;
  }

  async reportUnmatched(now = Date.now()) {
    for (const change of this.changes) {
      if (
        change.matched ||
        change.reported ||
        now - change.time < UNMATCHED_AFTER_MS
      ) {
        continue;
      }
      change.reported = true;
      const count = (this.unmatchedCount.get(change.bit) ?? 0) + 1;
      this.unmatchedCount.set(change.bit, count);
      await this.write({
        result: "not seen on cloud",
        bit: change.bit,
        currentCode: codeForBit(change.bit) ?? null,
        active: change.active,
        time: new Date(change.time).toISOString(),
        ...(count === NOISY_AFTER && {
          note: "Changes too often without a cloud event, ignoring from now on",
        }),
      });
    }
    this.changes = this.changes.filter(({ time }) => now - time < KEEP_MS);
  }

  // A register that isn't really a fault register would fill up the log.
  private isNoisy(bit: string) {
    return (this.unmatchedCount.get(bit) ?? 0) >= NOISY_AFTER;
  }

  private async write(entry: object) {
    const line = JSON.stringify(entry);
    console.log("Fault mapping:", line);
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, line + "\n");
    } catch (error) {
      console.error("Could not write the fault mapping log:", error);
    }
  }
}
