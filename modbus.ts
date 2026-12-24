import net from "node:net";

// Reads the inverter directly through the WiFi dongle (Modbus TCP).
// Only function 0x03 (read holding registers) is implemented on purpose:
// Modbus has no login and can change inverter settings.
const READ_HOLDING_REGISTERS = 0x03;
const TIMEOUT_MS = 5000;
const RETRY_AFTER_MS = 3000;

// The dongle stopped responding after a 76 register read. 40 is known to work.
const MAX_REGISTERS = 40;

const ERROR_REGISTER = 0x101e; // First of 3 fault registers
const BATTERY_REGISTER = 0x2000; // Battery SOC

// Every fault register holds 16 error codes in the same order as errorCodes.ts.
// This is the code of bit 0. Same mapping as the SolarTouch app uses for hybrid
// inverters.
const FIRST_CODE: { [register: number]: number } = {
  0x101f: 0, // Grid and PV
  0x101e: 16, // Inverter
  0x1020: 32, // Meter, logger and parallel
  0x2013: 48, // Battery and backup
  0x2213: 64, // Battery 2
  0x202b: 80, // Battery cables, meter phases and generator
};

export type InverterState = {
  soc: number | null; // null when the battery isn't reporting
  bits: Set<string>; // Active fault bits, for example "0x2013:2"
};

// The code in errorCodes.ts, or undefined when the bit is not known yet
export function codeForBit(key: string): number | undefined {
  const [register, bit] = key.split(":").map(Number);
  const firstCode = FIRST_CODE[register];
  return firstCode === undefined ? undefined : firstCode + bit;
}

export function codesForBits(bits: Set<string>) {
  const codes = new Set<number>();
  for (const bit of bits) {
    const code = codeForBit(bit);
    if (code !== undefined) {
      codes.add(code);
    }
  }
  return codes;
}

export class ModbusReader {
  private socket: net.Socket | null = null;
  private transactionId = 0;

  constructor(
    private host: string,
    private port: number,
    private unitId: number,
    private keepOpen: boolean
  ) {}

  // The dongle misses a request now and then, so a failed read is tried once
  // more before it counts as an error.
  async readState(): Promise<InverterState> {
    try {
      return await this.readOnce();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
      return await this.readOnce();
    }
  }

  // The connection is closed after every read unless keepOpen is set. Some
  // SolarMax inverters are reported to stop sending data to the cloud while a
  // connection is open.
  private async readOnce(): Promise<InverterState> {
    const faults: { [register: number]: number } = {};
    let soc: number;
    try {
      const errors = await this.read(ERROR_REGISTER, 3);
      errors.forEach((value, i) => (faults[ERROR_REGISTER + i] = value));
      const battery = await this.read(BATTERY_REGISTER, 20);
      soc = battery[0];
      faults[0x2013] = battery[0x13];
      // Read alone because the inverter rejects bigger reads around 0x2213.
      [faults[0x2213]] = await this.read(0x2213, 1);
      [faults[0x202b]] = await this.read(0x202b, 1);
    } finally {
      if (!this.keepOpen) {
        this.close();
      }
    }
    const bits = new Set<string>();
    for (const [register, value] of Object.entries(faults)) {
      for (let bit = 0; bit < 16; bit++) {
        if ((value >> bit) & 1) {
          bits.add(`0x${Number(register).toString(16)}:${bit}`);
        }
      }
    }
    const codes = codesForBits(bits);
    const batteryOffline = codes.has(48) || codes.has(56);
    return { soc: batteryOffline || soc > 100 ? null : soc, bits };
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }

  // Not safe to call in parallel. Any error closes the connection, so a late
  // reply can never be mistaken for the answer to a newer request.
  private async read(address: number, count: number): Promise<number[]> {
    if (count > MAX_REGISTERS) {
      throw new Error(`Refusing to read ${count} registers at once`);
    }
    try {
      const socket = this.socket ?? (await this.connect());
      return await this.request(socket, address, count);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(
        () => socket.destroy(new Error("Modbus connection timed out")),
        TIMEOUT_MS
      );
      socket.on("error", reject);
      socket.on("close", () => {
        clearTimeout(timer);
        if (this.socket === socket) {
          this.socket = null;
        }
      });
      socket.once("connect", () => {
        clearTimeout(timer);
        this.socket = socket;
        resolve(socket);
      });
    });
  }

  private request(
    socket: net.Socket,
    address: number,
    count: number
  ): Promise<number[]> {
    this.transactionId = (this.transactionId + 1) & 0xffff;
    const id = this.transactionId;

    const frame = Buffer.alloc(12);
    frame.writeUInt16BE(id, 0);
    frame.writeUInt16BE(6, 4); // Bytes that follow
    frame.writeUInt8(this.unitId, 6);
    frame.writeUInt8(READ_HOLDING_REGISTERS, 7);
    frame.writeUInt16BE(address, 8);
    frame.writeUInt16BE(count, 10);

    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);

      const finish = (error: Error | null, values: number[] = []) => {
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        error ? reject(error) : resolve(values);
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error("Modbus connection closed"));
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 9) {
          return;
        }
        if (buffer.readUInt16BE(0) !== id || buffer[6] !== this.unitId) {
          return finish(new Error("Unexpected Modbus reply"));
        }
        if (buffer[7] === (READ_HOLDING_REGISTERS | 0x80)) {
          return finish(new Error(`Modbus exception ${buffer[8]}`));
        }
        if (buffer[7] !== READ_HOLDING_REGISTERS || buffer[8] !== count * 2) {
          return finish(new Error("Malformed Modbus reply"));
        }
        if (buffer.length < 9 + count * 2) {
          return;
        }
        const values: number[] = [];
        for (let i = 0; i < count; i++) {
          values.push(buffer.readUInt16BE(9 + i * 2));
        }
        finish(null, values);
      };
      const timer = setTimeout(
        () => finish(new Error("Modbus reply timed out")),
        TIMEOUT_MS
      );

      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.write(frame);
    });
  }
}
