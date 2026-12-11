// A Minecraft client as far as hostname routing needs one, for the tests on
// the node harness (routing-node1.docker.test.ts). It runs from the stand-in
// image with its entrypoint replaced:
//
//   docker run --rm --network host --entrypoint node nodes-test-mc:stable \
//     /client.mjs <host> <port> <hostname> [--hold <ms>] [--status] [--login <name>]
//
// It sends a handshake for <hostname> (protocol 767, next state 1, or 2 with
// --login) and prints, one line each:
//   - by default: the server's first line (the stand-in's, see server.mjs);
//     with --hold it then waits, sends "ping" and prints the answer;
//   - --status: the JSON of the status answer;
//   - --login: the id of the first packet back after Login Start.
// "closed" when the connection ends before that, "timeout" when nothing comes.
import net from "node:net";

const PROTOCOL = 767;
const WAIT_MS = 15_000;

function usage() {
  console.error("Usage: client.mjs <host> <port> <hostname> [--hold <ms>] [--status] [--login <name>]");
  process.exit(2);
}

const [host, portText, hostname, ...options] = process.argv.slice(2);
const port = Number(portText);
if (!host || !hostname || !Number.isInteger(port) || port < 1 || port > 65535) usage();
let hold = null;
let status = false;
let login = null;
for (let i = 0; i < options.length; i++) {
  if (options[i] === "--hold" && /^[0-9]+$/.test(options[i + 1] ?? "")) hold = Number(options[++i]);
  else if (options[i] === "--status") status = true;
  else if (options[i] === "--login" && options[i + 1]) login = options[++i];
  else usage();
}

function varint(value) {
  const bytes = [];
  let rest = value >>> 0;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest) byte |= 0x80;
    bytes.push(byte);
  } while (rest);
  return Buffer.from(bytes);
}

/** A varint at `offset`: its value and size; null when not all of it has come. */
function readVarint(buffer, offset) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buffer.length) return null;
    const byte = buffer[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value: value >>> 0, size: i + 1 };
  }
  throw new Error("A varint longer than 5 bytes");
}

const text = (value) => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([varint(bytes.length), bytes]);
};
const packet = (id, ...fields) => {
  const body = Buffer.concat([varint(id), ...fields]);
  return Buffer.concat([varint(body.length), body]);
};
const unsignedShort = (value) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
};

/** The first whole packet in `buffer`: its id and data; null when it has not all come. */
function firstPacket(buffer) {
  const length = readVarint(buffer, 0);
  if (!length || buffer.length < length.size + length.value) return null;
  const body = buffer.subarray(length.size, length.size + length.value);
  const id = readVarint(body, 0);
  return { id: id.value, data: body.subarray(id.size) };
}

/** A string field at the start of a packet's data. */
function readText(data) {
  const length = readVarint(data, 0);
  return data.subarray(length.size, length.size + length.value).toString("utf8");
}

const socket = net.connect({ host, port });
let received = Buffer.alloc(0);
let lines = 0;
let done = false;

function finish(line, code = 0) {
  if (done) return;
  done = true;
  console.log(line);
  socket.destroy();
  process.exit(code);
}

let timer = setTimeout(() => finish("timeout", 1), WAIT_MS);

socket.on("connect", () => {
  socket.write(packet(0, varint(PROTOCOL), text(hostname), unsignedShort(port), varint(login === null ? 1 : 2)));
  if (status) socket.write(packet(0));
  // Login Start: the name and a UUID of zeros.
  if (login !== null) socket.write(packet(0, text(login), Buffer.alloc(16)));
});

socket.on("data", (chunk) => {
  received = Buffer.concat([received, chunk]);
  if (status || login !== null) {
    const answer = firstPacket(received);
    if (!answer) return;
    finish(login !== null ? String(answer.id) : readText(answer.data));
    return;
  }
  for (let end = received.indexOf("\n"); end !== -1; end = received.indexOf("\n")) {
    const line = received.subarray(0, end).toString("utf8");
    received = received.subarray(end + 1);
    lines++;
    if (hold === null || lines === 2) {
      finish(line);
      return;
    }
    // The first line of a held connection: wait, then ask once more.
    console.log(line);
    clearTimeout(timer);
    setTimeout(() => {
      socket.write("ping\n");
      timer = setTimeout(() => finish("timeout", 1), WAIT_MS);
    }, hold);
  }
});

socket.on("error", () => finish("closed"));
socket.on("close", () => finish("closed"));
