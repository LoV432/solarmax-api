import type { ModbusReader } from "./modbus";

// Everything the dashboard shows, read from the inverter in one go. The
// addresses are the ones the SolarTouch app uses for hybrid inverters.
const INVERTER = { start: 0x1001, count: 76 };
const BATTERY = { start: 0x2000, count: 28 };
const GRID = { start: 0x1300, count: 121 };

export type Telemetry = {
  time: number; // Epoch in ms
  mode: number;
  temperature: number;
  pv: { voltage: number; current: number; power: number }[];
  // Watts. Grid is positive when buying, battery is positive when discharging.
  // Gen is the generator port, which can also power a smart load.
  power: { pv: number; grid: number; battery: number; home: number; backup: number; gen: number };
  grid: { voltage: number; current: number; frequency: number };
  backup: { voltage: number; current: number; frequency: number };
  battery: { soc: number; voltage: number; current: number; temperature: number };
};

export async function readTelemetry(reader: ModbusReader): Promise<Telemetry> {
  const registers = new Map<number, number>();
  for (const { start, count } of [INVERTER, BATTERY, GRID]) {
    (await reader.read(start, count)).forEach((value, i) =>
      registers.set(start + i, value)
    );
  }
  return decode(registers, Date.now());
}

export function decode(registers: Map<number, number>, time: number): Telemetry {
  const u16 = (address: number) => {
    const value = registers.get(address);
    if (value === undefined) {
      throw new Error(`Register ${address} was not read`);
    }
    return value;
  };
  const s16 = (address: number) => (u16(address) << 16) >> 16;
  const s32 = (address: number) => (u16(address) << 16) | u16(address + 1);
  const round = (value: number) => Math.round(value * 1000) / 1000;

  const pv = [0x1010, 0x1014].map((address) => ({
    voltage: round(u16(address) / 10),
    current: round(s16(address + 1) / 100),
    power: round(s32(address + 2) / 10),
  }));
  const phases = (address: number, step: number) =>
    round((s32(address) + s32(address + step) + s32(address + 2 * step)) / 10);

  const telemetry: Telemetry = {
    time,
    mode: u16(0x101d),
    temperature: s16(0x101c),
    pv,
    power: {
      pv: round(pv.reduce((sum, { power }) => sum + power, 0)),
      grid: phases(0x1300, 2),
      battery: round(s32(0x2009) / 10),
      home: phases(0x130a, 2),
      backup: round((s32(0x1353) + s32(0x1359) + s32(0x135e)) / 10),
      gen: phases(0x136d, 5),
    },
    grid: {
      voltage: round(u16(0x131a) / 10),
      current: round(s32(0x131d) / 100),
      frequency: round(u16(0x1338) / 100),
    },
    backup: {
      voltage: round(u16(0x1350) / 10),
      current: round(s32(0x1351) / 100),
      frequency: round(u16(0x1355) / 100),
    },
    battery: {
      soc: u16(0x2000),
      voltage: round(u16(0x2006) / 10),
      current: round(s32(0x2007) / 100),
      temperature: s16(0x201b),
    },
  };
  checkPlausible(telemetry);
  return telemetry;
}

function checkPlausible({ power, battery, grid }: Telemetry) {
  const isPlausible =
    Object.values(power).every((watts) => Math.abs(watts) < 50_000) &&
    battery.soc <= 100 &&
    battery.voltage < 1000 &&
    grid.voltage < 500;
  if (!isPlausible) {
    throw new Error("The inverter returned impossible values");
  }
}

const READ_BEFORE_PAUSE_MS = 10_000;

// Remembers the last reading, so every open dashboard shares the same reads.
export class LiveData {
  private latest: Telemetry | null = null;
  private reading: Promise<Telemetry> | null = null;

  constructor(private reader: ModbusReader) {
    this.readBeforePause();
  }

  // Reads shortly before every pause, so a dashboard that is opened during one
  // has something recent to show.
  private readBeforePause() {
    const untilPause = this.reader.untilPause();
    if (untilPause === null) {
      return;
    }
    const wait = untilPause - READ_BEFORE_PAUSE_MS;
    if (wait <= 0) {
      setTimeout(() => this.readBeforePause(), untilPause + 1000);
      return;
    }
    setTimeout(async () => {
      await this.newerThan(0);
      this.readBeforePause();
    }, wait);
  }

  private read(): Promise<Telemetry> {
    this.reading ??= readTelemetry(this.reader)
      .then((telemetry) => (this.latest = telemetry))
      .finally(() => (this.reading = null));
    return this.reading;
  }

  // Returns the last reading when a new one fails or has to wait for an upload.
  // Its time shows how old it is.
  async newerThan(ms: number): Promise<Telemetry | null> {
    const isOld = !this.latest || Date.now() - this.latest.time > ms;
    if (isOld && this.reader.pauseLeft() === 0) {
      await this.read().catch((error) => {
        console.error("Dashboard read failed:", error.message);
      });
    }
    return this.latest;
  }
}
