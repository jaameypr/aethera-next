// A stand-in for a game server, for the tests that run against a real Docker
// (see single-vm.docker.test.ts). It does what the panel needs a server to
// do and nothing else: write a log, take console lines, keep files in /data,
// stop on a signal, and crash on request.
import fs from "node:fs";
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

// Stay up until told otherwise.
setInterval(() => {}, 60_000);
