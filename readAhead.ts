import type { ModbusConnection } from "./modbus";

const READ_AHEAD = 3;
const MAX_AGE_MS = 3000;
// A longer pause means the next read belongs to another page or refresh.
const SAME_PAGE_MS = 1000;
const REFUSED = 0x83;
const ILLEGAL_ADDRESS = 2;

type Entry = { reply: Promise<Buffer>; at: number; dropped: boolean };

// The app reads a page one small block at a time and waits for each reply, so a
// slow phone connection adds up. This remembers which read follows which, and
// asks the inverter for the next few before the app does. Replies are used once
// and only while they are fresh.
export class ReadAhead {
  private next = new Map<string, Buffer>();
  private ready = new Map<string, Entry>();
  private refused = new Map<string, Buffer>();
  private previous = "";
  private repliedAt = 0;

  constructor(private connection: ModbusConnection) {}

  async read(pdu: Buffer, isWanted: () => boolean): Promise<Buffer> {
    const key = pdu.toString("hex");
    if (this.previous && Date.now() - this.repliedAt < SAME_PAGE_MS) {
      this.next.set(this.previous, Buffer.from(pdu));
    }
    this.previous = key;

    let entry = this.ready.get(key);
    this.ready.delete(key);
    if (!entry || Date.now() - entry.at > MAX_AGE_MS) {
      this.dropReady(); // Wrong guess, don't make the app wait for the rest
      entry = undefined;
    }
    const reply = entry?.reply ?? this.fetch(key, pdu, isWanted);
    this.fetchNext(key);
    try {
      return await reply;
    } finally {
      this.repliedAt = Date.now();
    }
  }

  // Values read before a setting was changed must not be shown after it.
  clear() {
    this.dropReady();
    this.previous = "";
  }

  private dropReady() {
    for (const entry of this.ready.values()) {
      entry.dropped = true;
    }
    this.ready.clear();
  }

  private fetchNext(key: string) {
    for (let i = 0; i < READ_AHEAD; i++) {
      const pdu = this.next.get(key);
      if (!pdu) {
        return;
      }
      key = pdu.toString("hex");
      if (this.ready.has(key)) {
        continue;
      }
      const entry: Entry = {
        reply: this.fetch(key, pdu, () => !entry.dropped),
        at: Date.now(),
        dropped: false,
      };
      entry.reply.catch(() => {}); // Nobody may be waiting for it
      this.ready.set(key, entry);
    }
  }

  private async fetch(key: string, pdu: Buffer, isWanted: () => boolean) {
    // The inverter always refuses the same reads, so ask for those only once.
    const refused = this.refused.get(key);
    if (refused) {
      return refused;
    }
    const reply = await this.connection.request(pdu, isWanted);
    if (reply[0] === REFUSED && reply[1] === ILLEGAL_ADDRESS) {
      this.refused.set(key, reply);
    }
    return reply;
  }
}
