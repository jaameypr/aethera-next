// A backup worker that says how far it is once and then nothing more, as a
// worker stuck on a file would. It writes its process id where the test says
// and ends by itself after a while, so nothing is left behind if it is not
// ended.
const fs = require("node:fs");

if (process.env.SILENT_WORKER_PID_FILE) {
  fs.writeFileSync(process.env.SILENT_WORKER_PID_FILE, String(process.pid));
}
process.stdout.write(JSON.stringify({ t: "progress", percent: 5, message: "Starting" }) + "\n");
setTimeout(() => process.exit(0), 20_000);
