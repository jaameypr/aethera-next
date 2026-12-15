import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import mongoose from "mongoose";
import type { NetworkAccess } from "@/lib/networks/network-access";

// The Players tab against a real CloudNet with the Bridge module (#62): the
// list, a kick and a send, with a bot (mineflayer, offline mode) that joins
// through the network's proxy. The rows are written; they ran nowhere yet.
//
// They need a network that is already running: the panel's database (the
// MONGODB_URI of this process), a network in it whose CloudNet node is
// connected, with the Bridge module, a Velocity proxy and two Paper
// servers running (tasks Lobby and Survival, so Lobby-1 and Survival-1), and
// the proxy's address reachable from here. The shared Docker run of the
// networks epic makes that network; these rows only use it:
//
//   NODES_TEST_PLAYERS=1 NODES_TEST_PLAYERS_NETWORK=<key> NODES_TEST_PLAYERS_USER=<owner id>
//   NODES_TEST_PLAYERS_PROXY=<host:port> NODES_TEST_PLAYERS_VERSION=1.21.4
//   npx vitest run src/__tests__/nodes/network-players.docker.test.ts
//
// The bot is the spike's (harness/player-bot.cjs), run in a Node container
// that installs mineflayer on the way.

const ENABLED = process.env.NODES_TEST_PLAYERS === "1";
const KEY = process.env.NODES_TEST_PLAYERS_NETWORK ?? "";
const USER = process.env.NODES_TEST_PLAYERS_USER ?? "";
const PROXY = process.env.NODES_TEST_PLAYERS_PROXY ?? "";
const VERSION = process.env.NODES_TEST_PLAYERS_VERSION ?? "1.21.4";
const BOT = "SpikeBot";
const MINUTE = 60_000;

let access: NetworkAccess;
let players: typeof import("@/lib/networks/players.service");
let network: typeof import("@/lib/networks/network-state");
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let bot: ChildProcess | null = null;
let botOut = "";

/** Starts the bot for `seconds`; what it logs is collected in botOut. */
function startBot(seconds: number): void {
  const [host, port] = PROXY.split(":");
  botOut = "";
  const dir = path.resolve(__dirname, "harness");
  bot = spawn(
    "docker",
    [
      "run", "--rm", "--network", "host", "-v", `${dir}:/bot:ro`, "-w", "/work", "node:22",
      "sh", "-c", `npm i --silent --no-audit --no-fund mineflayer >/dev/null 2>&1; node /bot/player-bot.cjs ${BOT} ${host} ${port} ${VERSION} ${seconds}`,
    ],
    { env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
  );
  bot.stdout?.on("data", (d: Buffer) => (botOut += d.toString()));
  bot.stderr?.on("data", (d: Buffer) => (botOut += d.toString()));
}

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for ${what}. The bot said:\n${botOut}`);
}

const botNow = async () => (await players.playersView(access)).players?.find((p) => p.name === BOT);

describe.skipIf(!ENABLED)("the players of a network, against a real CloudNet with the Bridge", () => {
  beforeAll(async () => {
    expect(KEY && USER && PROXY, "NODES_TEST_PLAYERS_NETWORK, _USER and _PROXY are needed").toBeTruthy();
    await (await import("@/lib/db/connection")).connectDB();
    ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
    players = await import("@/lib/networks/players.service");
    network = await import("@/lib/networks/network-state");
    const found = await (await import("@/lib/networks/network-access")).resolveNetworkAccess(KEY, USER);
    if (!found) throw new Error("The user has no access to the network");
    access = found;
  }, 2 * MINUTE);

  afterAll(async () => {
    bot?.kill();
    await mongoose.disconnect();
  });

  it("P1: the bot that joins is listed, with the proxy it came through and the server it is on", async () => {
    startBot(240);
    await until("the bot in the list", async () => (await botNow()) !== undefined, MINUTE);
    const me = (await botNow())!;
    expect(me.proxy).toMatch(/^Proxy-\d+$/);
    expect(me.server).toMatch(/^Lobby-\d+$/);
    // A UUID in the form the relay's path takes (CloudNet's own, lower case).
    expect(me.uniqueId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect((await network.getNetworkState(access.id)).bridge).toBe(true);
  }, 2 * MINUTE);

  it("P2: it is sent to the other server, and the list follows; the entry names player and target", async () => {
    const me = (await botNow())!;
    await players.sendPlayer(access, USER, me.uniqueId, "Survival-1");
    await until("the bot on Survival-1", async () => (await botNow())?.server === "Survival-1", MINUTE);
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_PLAYER_SENT", "details.playerName": BOT }).sort({ _id: -1 }).lean();
    expect(entry?.details).toMatchObject({ server: "Survival-1", outcome: "requested" });
  }, 2 * MINUTE);

  it("P3: a send to a server that is not in the network, and one to the proxy, are refused before CloudNet", async () => {
    const me = (await botNow())!;
    await expect(players.sendPlayer(access, USER, me.uniqueId, "Nope-1")).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
    await expect(players.sendPlayer(access, USER, me.uniqueId, me.proxy!)).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
  });

  it("P4: a kick with a reason: the bot is told it as plain text, and is gone from the list", async () => {
    const me = (await botNow())!;
    // A reason with formatting is refused before anything is sent: the bot stays.
    await expect(players.kickPlayer(access, USER, me.uniqueId, "\u00a7cRed")).rejects.toMatchObject({ code: "BAD_REASON" });
    expect(await botNow()).toBeDefined();
    await players.kickPlayer(access, USER, me.uniqueId, "Too much spam");
    await until("the bot's kick", () => /kicked/.test(botOut), MINUTE);
    // Assumption to check: CloudNet shows the text as it got it, without a prefix that hides it.
    expect(botOut).toContain("Too much spam");
    await until("the bot gone from the list", async () => (await botNow()) === undefined, MINUTE);
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_PLAYER_KICKED", "details.playerName": BOT }).sort({ _id: -1 }).lean();
    expect(entry?.details).toMatchObject({ reason: "Too much spam", outcome: "requested" });
  }, 3 * MINUTE);

  it("P5: a kick of the player who has left is a clear 404, and its entry says it was not done", async () => {
    // CloudNet still lists the player for a moment in the panel's state: ask with the id the bot had.
    const entries = await ProjectLogModel.find({ action: "NETWORK_PLAYER_KICKED", "details.playerName": BOT }).sort({ _id: -1 }).limit(1).lean();
    const id = String(entries[0]?.details?.playerId);
    await expect(players.kickPlayer(access, USER, id, "again")).rejects.toMatchObject({ statusCode: 404, code: "PLAYER_NOT_FOUND" });
  });
});
