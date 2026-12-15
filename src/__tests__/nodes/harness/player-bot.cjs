// node bot.js <name> <host> <port> <version> <seconds>: an offline-mode player; logs every join, switch, chat and kick.
const mineflayer = require("mineflayer");
const [, , username, host, port, version, seconds] = process.argv;
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), username, ...a);
const bot = mineflayer.createBot({ username, host, port: Number(port), version, auth: "offline", physicsEnabled: false, checkTimeoutInterval: 120000 });
let n = 0;
bot.on("login", () => log("login #" + ++n, "uuid", bot._client.uuid));
bot.on("spawn", () => log("spawn"));
bot.on("messagestr", (m) => log("chat:", m));
bot.on("kicked", (r, loggedIn) => log("kicked", loggedIn, typeof r === "string" ? r : JSON.stringify(r)));
bot.on("error", (e) => log("error", e.message));
bot.on("end", (r) => { log("end", r); process.exit(0); });
setTimeout(() => { log("quit by itself"); bot.quit(); }, Number(seconds) * 1000);
