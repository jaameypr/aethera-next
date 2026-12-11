// A stand-in for a game server, for the tests that run against a real Docker
// (see single-vm.docker.test.ts). It does what the panel needs a server to
// do and nothing else: write a log, take console lines, keep files in /data,
// stop on a signal, and crash on request. For hostname routing
// (routing-node1.docker.test.ts) it listens on the game's port and says who
// it is and how a connection reached it (see client.mjs).
import fs from "node:fs";
import net from "node:net";
import readline from "node:readline";

const DATA = "/data";

function log(message) {
  const time = new Date().toISOString().slice(11, 19);
  console.log(`[${time}] [Server thread/INFO]: ${message}`);
}

log("Starting stand-in server");

if (fs.existsSync(`${DATA}/crash-on-start`)) {
  log("Crashing on start, as asked");
  process.exit(1);
}

if (!fs.existsSync(`${DATA}/server.properties`)) {
  fs.writeFileSync(`${DATA}/server.properties`, "motd=A stand-in server\n");
}
fs.mkdirSync(`${DATA}/world`, { recursive: true });
fs.writeFileSync(`${DATA}/world/level.dat`, "level data");

log('Done (0.1s)! For help, type "help"');

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const [command, ...rest] = line.trim().split(" ");
  const argument = rest.join(" ");

  if (command === "say") {
    log(`[Server] ${argument}`);
  } else if (command === "cat") {
    try {
      log(`cat ${argument}: ${fs.readFileSync(`${DATA}/${argument}`, "utf8")}`);
    } catch {
      log(`cat ${argument}: no such file`);
    }
  } else if (command === "save-off") {
    log("Automatic saving is now disabled");
  } else if (command === "save-all") {
    log("Saved the game");
  } else if (command === "save-on") {
    log("Automatic saving is now enabled");
  } else if (command === "stop") {
    log("Stopping the server");
    process.exit(0);
  } else if (command === "crash") {
    log("Crashing, as asked");
    process.exit(1);
  } else if (command) {
    log(`Unknown command: ${command}`);
  }
});

process.on("SIGTERM", () => {
  log("Saving the world and stopping");
  process.exit(0);
});

/** How a PROXY protocol v2 header starts. */
const PROXY_V2 = Buffer.from("0d0a0d0a000d0a515549540a", "hex");

/**
 * The PROXY v2 header at the start of `head`: its length and the source it
 * names (IPv4 over TCP only, else null); null when there is none, "more"
 * when too few bytes have come to tell.
 */
function proxyHeader(head) {
  if (head.length < PROXY_V2.length) return PROXY_V2.subarray(0, head.length).equals(head) ? "more" : null;
  if (!head.subarray(0, PROXY_V2.length).equals(PROXY_V2)) return null;
  if (head.length < 16) return "more";
  const length = 16 + head.readUInt16BE(14);
  if (head.length < length) return "more";
  const source = head[13] === 0x11 && length >= 28 ? [...head.subarray(16, 20)].join(".") : null;
  return { length, source };
}

// The game's port. The first bytes of a connection say whether it came with a
// PROXY header; the answer is one line, then "pong" to each line "ping".
const port = Number(process.env.SERVER_PORT ?? 25565);
net
  .createServer((socket) => {
    let head = Buffer.alloc(0);
    let answered = false;
    let rest = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (!answered) {
        head = Buffer.concat([head, chunk]);
        const proxy = proxyHeader(head);
        if (proxy === "more") return;
        answered = true;
        const name = process.env.STAND_IN_NAME ?? "";
        socket.write(`${JSON.stringify({ name, proxy: proxy !== null, source: proxy?.source ?? null })}\n`);
        // What follows the header: the handshake, then the client's lines.
        chunk = head.subarray(proxy?.length ?? 0);
      }
      rest += chunk.toString("latin1");
      for (let end = rest.indexOf("\n"); end !== -1; end = rest.indexOf("\n")) {
        if (rest.slice(0, end).endsWith("ping")) socket.write("pong\n");
        rest = rest.slice(end + 1);
      }
    });
  })
  .on("error", (err) => log(`Cannot listen on port ${port}: ${err.message}`))
  .listen(port);

// Stay up until told otherwise.
setInterval(() => {}, 60_000);
