import dgram from "node:dgram";
import net from "node:net";
import type { ModbusConnection } from "./modbus";
import { ReadAhead } from "./readAhead";

// Makes the SolarTouch app's local WiFi mode work without the dongle's hotspot.
// The app broadcasts a search on the phone's network, then opens Modbus TCP to
// whichever address answered. The dongle doesn't answer that search and only
// accepts one connection, so we answer it and share our connection.
const SEARCH_PORT = 48899;
const SEARCH_MESSAGE = "HF-A11ASSISTHREAD";
const APP_PORT = 502; // Fixed in the app
// The app only lists names with a known prefix, "S9**" is shown as "6000SP_"
const DEVICE_NAME = "S9**Onyx";

const READ = 0x03;
const WRITES = [0x06, 0x10];
const ILLEGAL_FUNCTION = 1;
// The app stops waiting after 2.5 seconds and doesn't number its requests, so
// it would take a late reply for the answer to its next request.
const APP_TIMEOUT_MS = 2400;
// The app refreshes every 10 seconds, so keep the connection open in between.
const APP_HOLD_MS = 15000;
// The app sends each request in one go, so older leftovers are not part of one.
const LEFTOVER_MS = 1000;

export function startAppBridge(
  connection: ModbusConnection,
  allowWrites: boolean
) {
  const search = dgram.createSocket("udp4");
  search.on("message", (message, from) => {
    if (message.toString("latin1").startsWith(SEARCH_MESSAGE)) {
      console.log("SolarTouch search from", from.address);
      const { address } = search.address();
      search.send(
        `${address},000000000000,${DEVICE_NAME}`,
        from.port,
        from.address
      );
    }
  });
  search.on("error", (error) => {
    console.error("App bridge search failed:", error.message);
  });
  search.bind(SEARCH_PORT);

  const readAhead = new ReadAhead(connection);
  const server = net.createServer((socket) => {
    handleApp(socket, connection, readAhead, allowWrites);
  });
  server.on("error", (error) => {
    console.error("App bridge failed:", error.message);
  });
  server.listen(APP_PORT, "0.0.0.0", () => {
    console.log(
      "App bridge is ready,",
      allowWrites ? "the app can change settings" : "read-only"
    );
  });
}

function handleApp(
  socket: net.Socket,
  connection: ModbusConnection,
  readAhead: ReadAhead,
  allowWrites: boolean
) {
  const address = socket.remoteAddress;
  console.log("App connected from", address);
  let buffer = Buffer.alloc(0);
  let receivedAt = 0;
  let latestRequest = 0;

  socket.on("data", (chunk) => {
    if (Date.now() - receivedAt > LEFTOVER_MS) {
      buffer = Buffer.alloc(0);
    }
    receivedAt = Date.now();
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 6) {
      const length = buffer.readUInt16BE(4);
      if (buffer.readUInt16BE(2) !== 0 || length < 2 || length > 254) {
        // The app sends some requests in their Bluetooth form, for example on
        // the hybrid "Other" page. It logs out if the connection closes, so
        // ignore them and let it carry on with its next request.
        console.log("Ignored an unreadable request from the app");
        buffer = Buffer.alloc(0);
        return;
      }
      if (buffer.length < 6 + length) {
        return;
      }
      const header = buffer.subarray(0, 7);
      const pdu = buffer.subarray(7, 6 + length);
      buffer = buffer.subarray(6 + length);
      answer(header, pdu);
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => console.log("App disconnected from", address));

  const answer = async (header: Buffer, pdu: Buffer) => {
    const isWrite = WRITES.includes(pdu[0]);
    // The app drops its current request when another page opens. It would take
    // the reply to that one for the answer to its next request and show values
    // next to the wrong names, so only the newest request gets a reply.
    const request = ++latestRequest;
    const isLatest = () => request === latestRequest;
    let reply: Buffer;
    if (pdu[0] === READ || (isWrite && allowWrites)) {
      const deadline = Date.now() + APP_TIMEOUT_MS;
      try {
        connection.hold(APP_HOLD_MS);
        const isWanted = () =>
          !socket.destroyed && Date.now() < deadline && (isWrite || isLatest());
        if (isWrite) {
          readAhead.clear();
          reply = await connection.request(pdu, isWanted);
          readAhead.clear();
        } else {
          reply = await readAhead.read(pdu, isWanted);
        }
      } catch (error) {
        if (!isLatest()) {
          return;
        }
        console.error(
          "App request failed:",
          error instanceof Error ? error.message : error
        );
        return;
      }
      if (!isLatest()) {
        return;
      }
      if (Date.now() >= deadline) {
        console.error("App request failed: the reply was too late");
        return;
      }
      if (reply[0] === (READ | 0x80) && pdu.length === 5) {
        reply = emptyReply(pdu.readUInt16BE(3));
      }
    } else {
      console.log(`Blocked function ${pdu[0]} from the app`);
      reply = Buffer.from([pdu[0] | 0x80, ILLEGAL_FUNCTION]);
    }
    if (socket.destroyed) {
      return;
    }
    const replyHeader = Buffer.from(header);
    replyHeader.writeUInt16BE(reply.length + 1, 4);
    socket.write(Buffer.concat([replyHeader, reply]));
  };
}

// The app asks for some values that not every inverter has, like a second
// battery. It doesn't understand the inverter's refusal: it waits 2.5 seconds
// for each one, which adds up to more than the 20 seconds after which it starts
// over, so it never shows anything. It also crashes on some missing values.
function emptyReply(count: number) {
  const reply = Buffer.alloc(2 + count * 2);
  reply[0] = READ;
  reply[1] = count * 2;
  return reply;
}
