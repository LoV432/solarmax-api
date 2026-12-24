import net from "node:net";

// Reads the inverter directly through the WiFi dongle (Modbus TCP).
// The poller only uses function 0x03 (read holding registers) on purpose: Modbus
// has no login and can change inverter settings.
const READ_HOLDING_REGISTERS = 0x03;
const TIMEOUT_MS = 5000;
const RETRY_AFTER_MS = 3000;

const IDLE_CLOSE_MS = 1000;
// The dongle refuses a new connection for about a second after the last one.
const REOPEN_AFTER_MS = 1500;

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
  constructor(private connection: ModbusConnection) {}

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

  private async readOnce(): Promise<InverterState> {
    const faults: { [register: number]: number } = {};
    const errors = await this.read(ERROR_REGISTER, 3);
    errors.forEach((value, i) => (faults[ERROR_REGISTER + i] = value));
    const battery = await this.read(BATTERY_REGISTER, 20);
    const soc = battery[0];
    faults[0x2013] = battery[0x13];
    // Read alone because the inverter rejects bigger reads around 0x2213.
    [faults[0x2213]] = await this.read(0x2213, 1);
    [faults[0x202b]] = await this.read(0x202b, 1);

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

  private async read(address: number, count: number): Promise<number[]> {
    const pdu = Buffer.alloc(5);
    pdu.writeUInt8(READ_HOLDING_REGISTERS, 0);
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(count, 3);
    const reply = await this.connection.request(pdu);
    if (reply[0] === (READ_HOLDING_REGISTERS | 0x80)) {
      throw new Error(`Modbus exception ${reply[1]}`);
    }
    if (
      reply[0] !== READ_HOLDING_REGISTERS ||
      reply[1] !== count * 2 ||
      reply.length !== 2 + count * 2
    ) {
      throw new Error("Malformed Modbus reply");
    }
    const values: number[] = [];
    for (let i = 0; i < count; i++) {
      values.push(reply.readUInt16BE(2 + i * 2));
    }
    return values;
  }
}

// The dongle only accepts one connection, so everything that talks to it shares
// this one. Requests are sent one at a time. The connection is closed shortly
// after the last request unless keepOpen is set, because the dongle stops
// sending data to the cloud while a connection is open.
export class ModbusConnection {
  private socket: net.Socket | null = null;
  private transactionId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;
  private holdUntil = 0;
  private closedAt = 0;

  constructor(
    private host: string,
    private port: number,
    private unitId: number,
    private keepOpen: boolean
  ) {}

  // Keeps the connection open for this long even if nothing is sent.
  hold(ms: number) {
    this.holdUntil = Date.now() + ms;
  }

  // Sends a request without the Modbus TCP header and returns the reply the
  // same way. isWanted is checked when it's this request's turn.
  request(pdu: Buffer, isWanted = () => true): Promise<Buffer> {
    const result = this.queue.then(async () => {
      if (!isWanted()) {
        throw new Error("Waited too long for the inverter");
      }
      clearTimeout(this.idleTimer);
      try {
        const socket = this.socket ?? (await this.connect());
        return await this.exchange(socket, pdu);
      } catch (error) {
        // A late reply must never be taken for the answer to a newer request.
        this.close();
        throw error;
      } finally {
        if (!this.keepOpen) {
          this.idleTimer = setTimeout(
            () => this.close(),
            Math.max(IDLE_CLOSE_MS, this.holdUntil - Date.now())
          );
        }
      }
    });
    this.queue = result.catch(() => {});
    return result;
  }

  close() {
    clearTimeout(this.idleTimer);
    if (this.socket) {
      this.closedAt = Date.now();
      this.socket.destroy();
      this.socket = null;
    }
  }

  private async connect(): Promise<net.Socket> {
    const wait = this.closedAt + REOPEN_AFTER_MS - Date.now();
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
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
          this.closedAt = Date.now();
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

  private exchange(socket: net.Socket, pdu: Buffer): Promise<Buffer> {
    this.transactionId = (this.transactionId + 1) & 0xffff;
    const id = this.transactionId;

    const header = Buffer.alloc(7);
    header.writeUInt16BE(id, 0);
    header.writeUInt16BE(pdu.length + 1, 4); // Bytes that follow
    header.writeUInt8(this.unitId, 6);

    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);

      const finish = (error: Error | null, reply = Buffer.alloc(0)) => {
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        error ? reject(error) : resolve(reply);
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error("Modbus connection closed"));
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 9) {
          return;
        }
        const end = 6 + buffer.readUInt16BE(4);
        if (
          buffer.readUInt16BE(0) !== id ||
          buffer[6] !== this.unitId ||
          (buffer[7] & 0x7f) !== pdu[0] ||
          end < 9 ||
          end > 260
        ) {
          return finish(new Error("Unexpected Modbus reply"));
        }
        if (buffer.length >= end) {
          finish(null, buffer.subarray(7, end));
        }
      };
      const timer = setTimeout(
        () => finish(new Error("Modbus reply timed out")),
        TIMEOUT_MS
      );

      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.write(Buffer.concat([header, pdu]));
    });
  }
}
