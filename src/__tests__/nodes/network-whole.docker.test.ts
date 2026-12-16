import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import type { ConsoleFeedEvent } from "@/lib/networks/console-feed";
import type { NetworkAccess } from "@/lib/networks/network-access";
import type { ServiceChange } from "@/lib/networks/service-changes";
import type { ServiceView } from "@/lib/networks/service-types";
import type { NetworkState } from "@/lib/networks/state-types";
import { CLOUDNET_STOP_SECONDS } from "@/lib/nodes/install-cloudnet";
import { NETWORK as DOCKER_NETWORK, docker, exec, playerBotImage } from "./harness/harness";
import { LIVE_PAPER } from "./harness/live-network";

// What a network does when several things meet, which only a real CloudNet
// shows: a template carried over to another game mode as a zip, a file edited
// while its server runs, a backup of a world that is written to, the live log
// over a restart, the state while CloudNet itself starts anew, a start right
// after a stop, and a player who comes while a backup is restored.
//
// They need what network-disk.docker.test.ts and network-players.docker.test.ts
// need together. network-live.docker.test.ts makes that network and runs
// these rows on it:
//
//   NODES_TEST_LIVE=1 npx vitest run src/__tests__/nodes/network-live.docker.test.ts -t "a network as a whole"
//
// In a process that has such a network by other means, with Proxy-1, Lobby-1
// and Survival-1 running: NODES_TEST_WHOLE=1 NODES_TEST_STATE_NETWORK=<network id>
// NODES_TEST_STATE_MACHINE=<container> NODES_TEST_PLAYERS_PROXY=<host:port>.

const ENABLED = process.env.NODES_TEST_WHOLE === "1";
let NETWORK = "";
let MACHINE = "";
let PROXY = "";
const STATIC = "Survival-1";
const FOLDER = `/opt/cloudnet/local/services/${STATIC}`;
const BOT = "WholeBot";
const BOT_CONTAINER = "nodes-test-live-bot";
const MINUTE = 60_000;

let access: NetworkAccess;
let owner: string;
let node: string;
let client: typeof import("@/lib/networks/cloudnet-client");
let view: typeof import("@/lib/networks/service-view");
let control: typeof import("@/lib/networks/service-control");
let services: typeof import("@/lib/networks/service-console");
let states: typeof import("@/lib/networks/network-state");
let stops: typeof import("@/lib/networks/service-stops");
let feed: typeof import("@/lib/networks/console-feed");
let files: typeof import("@/lib/networks/service-files.service");
let backups: typeof import("@/lib/networks/network-backups.service");
let players: typeof import("@/lib/networks/players.service");
let templates: typeof import("@/lib/networks/templates.service");
let disk: typeof import("@/lib/networks/service-disk");
let bot: ChildProcess | null = null;
let botOut = "";

async function until<T>(what: string, look: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs: number): Promise<T> {
  for (const end = Date.now() + timeoutMs; ; ) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function root(script: string, timeoutMs = MINUTE): string {
  const run = exec(MACHINE, script, { timeoutMs });
  if (run.status !== 0) throw new Error(`${script}: ${run.status}: ${run.out}`);
  return run.out.trim();
}

const seen = async (name: string): Promise<ServiceView | null> => (await view.networkServiceView(access, name)).service;
const inPhase = (name: string, phase: string, timeoutMs = 4 * MINUTE) =>
  until(`${name} to be ${phase}`, async () => {
    const service = await seen(name);
    return service?.phase === phase && !service.stopping && service;
  }, timeoutMs);
const change = (name: string, action: ServiceChange) => control.changeNetworkService(access, owner, name, action);
const command = (line: string) => client.cloudnetCommand(node, line);
const codeOf = (p: Promise<unknown>) => p.then(() => "not refused", (err: { code?: string }) => String(err.code));
const log = () => root(`cat ${FOLDER}/logs/latest.log`);

const backup = async (id: string) => (await backups.listNetworkBackups(access, STATIC)).backups.find((b) => b.id === id)!;
const restored = (id: string) =>
  until("the restore's end", async () => {
    const { restore } = await backup(id);
    return restore && restore.state !== "running" && restore;
  }, 10 * MINUTE);

function join(seconds: number): void {
  const [host, port] = PROXY.split(":");
  botOut = "";
  docker(["rm", "-f", BOT_CONTAINER]);
  const script = path.resolve(__dirname, "harness/player-bot.cjs");
  bot = spawn(
    "docker",
    [
      "run", "--rm", "--name", BOT_CONTAINER, "--network", DOCKER_NETWORK, "-v", `${script}:/bot/player-bot.cjs:ro`, playerBotImage(),
      "node", "/bot/player-bot.cjs", BOT, host, port, process.env.NODES_TEST_PLAYERS_VERSION ?? LIVE_PAPER, String(seconds),
    ],
    { env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
  );
  bot.stdout?.on("data", (d: Buffer) => (botOut += d.toString()));
  bot.stderr?.on("data", (d: Buffer) => (botOut += d.toString()));
}
const me = async () => (await players.playersView(access)).players?.find((p) => p.name === BOT);
const isOn = (server: string, timeoutMs: number) =>
  until(`the player on ${server}`, async () => (await me())?.server === server, timeoutMs).catch(async (err: Error) => {
    throw new Error(`${err.message}; the list says ${JSON.stringify(await me())}; the player:\n${botOut}`);
  });

describe.skipIf(!ENABLED)("a network as a whole, against a real CloudNet", () => {
  beforeAll(async () => {
    NETWORK = process.env.NODES_TEST_STATE_NETWORK ?? "";
    MACHINE = process.env.NODES_TEST_STATE_MACHINE ?? "";
    PROXY = process.env.NODES_TEST_PLAYERS_PROXY ?? "";
    expect(NETWORK && MACHINE && PROXY, "NODES_TEST_STATE_NETWORK, _MACHINE and NODES_TEST_PLAYERS_PROXY are needed").toBeTruthy();
    await (await import("@/lib/db/connection")).connectDB();
    client = await import("@/lib/networks/cloudnet-client");
    view = await import("@/lib/networks/service-view");
    control = await import("@/lib/networks/service-control");
    services = await import("@/lib/networks/service-console");
    states = await import("@/lib/networks/network-state");
    stops = await import("@/lib/networks/service-stops");
    feed = await import("@/lib/networks/console-feed");
    files = await import("@/lib/networks/service-files.service");
    backups = await import("@/lib/networks/network-backups.service");
    players = await import("@/lib/networks/players.service");
    templates = await import("@/lib/networks/templates.service");
    disk = await import("@/lib/networks/service-disk");
    const { NetworkModel } = await import("@/lib/db/models/network");
    owner = String((await NetworkModel.findById(NETWORK).lean())?.owner);
    access = await (await import("@/lib/networks/network-access")).assertStillHolding(NETWORK, owner, "network.services");
    const connected = (await states.getNetworkState(NETWORK)).nodes.find((one) => one.connected);
    if (!connected) throw new Error("No node of the network is connected");
    node = connected.id;
    playerBotImage();
    // What a run before this one left, where the network was kept.
    if (exec(MACHINE, "test -e /opt/cloudnet/local/tasks/Arena.json").status === 0) await command("tasks delete Arena");
    root(`rm -rf /opt/cloudnet/local/templates/Arena /opt/cloudnet/local/templates/Lobby/default/carried.txt ${FOLDER}/plugins/Edited`);
  }, 10 * MINUTE);

  afterAll(async () => {
    bot?.kill();
    docker(["rm", "-f", BOT_CONTAINER]);
    feed?.forgetConsoleFeeds();
    stops?.forgetServiceStops();
    backups?.forgetNetworkBackups();
    states?.forgetNetworkStates();
    if (process.env.NODES_TEST_LIVE !== "1") await mongoose.disconnect();
  });

  it("W1: a template goes as a zip into a second game mode, whose server runs with what is in it", async () => {
    const { acceptTemplatePiece, finishTemplateUpload } = await import("@/lib/networks/template-uploads.service");
    const { AsyncJobModel } = await import("@/lib/db/models/async-job");
    const place = (prefix: string) => templates.templatePlace(access, node, { storage: "local", prefix, name: "default" });
    const from = await place("Lobby");
    await templates.writeTemplateFile(from, owner, "carried.txt", "from the lobby", "none");
    const zip = Buffer.from(await new Response((await templates.downloadTemplate(from, owner, null)).stream as never).arrayBuffer());

    expect((await command("tasks create Arena MINECRAFT_SERVER")).join("\n")).toMatch(/successfully created/);
    await command("tasks task Arena set maxHeapMemory 1024");
    const to = await place("Arena");
    if ((await codeOf(templates.assertTemplate(to))) !== "not refused") await templates.makeTemplate(to, owner);
    const id = randomUUID();
    const PIECE = 8 * 1024 * 1024;
    for (let offset = 0; offset < zip.byteLength; offset += PIECE) {
      await acceptTemplatePiece(to, owner, id, { offset, size: zip.byteLength, purpose: "template-zip", data: zip.subarray(offset, offset + PIECE) });
    }
    const { jobId } = await finishTemplateUpload(to, owner, id, { name: "lobby.zip" });
    const job = await until("the upload's job", async () => {
      const now = await AsyncJobModel.findById(jobId).lean();
      return now?.status !== "running" && now;
    }, 5 * MINUTE);
    expect(job).toMatchObject({ status: "done" });

    await command("create by Arena 1 --start");
    await inPhase("Arena-1", "running");
    expect(root("cat /opt/cloudnet/temp/services/Arena-1_*/carried.txt")).toBe("from the lobby");
    expect((await change("Arena-1", "stop")).outcome).toBe("stopping");
    await until("Arena-1 to be gone", async () => (await seen("Arena-1")) === null, 2 * MINUTE);
    // The rows of #58 count the game modes, where the network is kept for another run.
    await command("tasks delete Arena");
  }, 12 * MINUTE);

  it("W2: a file edited in the panel while its server runs is there after its stop and the next start", async () => {
    const place = await disk.servicePlace(access, STATIC);
    const motd = `Edited while it ran ${Date.now()}`;
    const { content, version } = await files.readServiceFile(place, "server.properties");
    const { version: mine } = await files.writeServiceFile(place, owner, "server.properties", content.replace(/^motd=.*$/m, `motd=${motd}`), version);
    expect(await codeOf(files.writeServiceFile(place, owner, "server.properties", "x", version))).toBe("FILE_CHANGED");
    expect((await files.readServiceFile(place, "server.properties")).version).toBe(mine);
    await files.writeServiceFile(place, owner, "plugins/Edited/config.yml", "a: 1\n", "none");

    expect(await change(STATIC, "stop")).toMatchObject({ outcome: "stopping" });
    await inPhase(STATIC, "stopped");
    // Nothing the server wrote as it stopped took it back.
    expect((await files.readServiceFile(place, "server.properties")).content.split(/\r?\n/)).toContain(`motd=${motd}`);
    expect(await change(STATIC, "start")).toMatchObject({ outcome: "done" });
    const back = await inPhase(STATIC, "running");
    expect(back.motd).toBe(motd);
    expect((await files.readServiceFile(place, "plugins/Edited/config.yml")).content).toBe("a: 1\n");
  }, 8 * MINUTE);

  it("W3: the live log goes on over a restart, with the end and the new start in it", async () => {
    const found = await services.findService(access, STATIC);
    const events: ConsoleFeedEvent[] = [];
    const leave = feed.subscribeFeed("test:restart", services.serviceReader(NETWORK, found), (event) => events.push(event));
    const lines = () => events.flatMap((event) => (event.type === "lines" ? event.lines : []));
    try {
      await until("the log", () => events.length > 0, 10_000);
      expect(await change(STATIC, "restart")).toMatchObject({ outcome: "stopping" });
      await until("the new start in the log", () => /Done \([\d.]+s\)!/.test(lines().join("\n")), 4 * MINUTE);
    } finally {
      leave();
    }
    const text = lines().join("\n");
    expect(text.indexOf("Stopping server")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Stopping server")).toBeLessThan(text.search(/Done \([\d.]+s\)!/));
    // It was never said to be gone, and no line was missed.
    expect(events.filter((event) => event.type === "state" || (event.type === "lines" && event.gap))).toEqual([]);
    await inPhase(STATIC, "running");
  }, 6 * MINUTE);

  it("W4: a start while it still stops is refused, and one right after the stop works", async () => {
    expect(await change(STATIC, "stop")).toMatchObject({ outcome: "stopping" });
    expect(await codeOf(change(STATIC, "start"))).toBe("SERVICE_STOPPING");
    await inPhase(STATIC, "stopped");
    const asked = Date.now();
    expect(await change(STATIC, "start")).toMatchObject({ outcome: "done", name: STATIC });
    const back = await inPhase(STATIC, "running");
    expect(back.startedAt).toBeGreaterThan(asked - 5000);
    // One process of it, not two.
    expect(root(`ls -l /proc/[0-9]*/cwd 2>/dev/null | grep -c ' ${FOLDER}$'`)).toBe("1");
  }, 8 * MINUTE);

  it("W5: a world that is written to all the time is backed up whole, and runs when it is put back", async () => {
    await command(`service ${STATIC} command forceload add 0 0 256 256`);
    // A change of many chunks, again and again, while the backup is made.
    let writing = true;
    const writer = (async () => {
      for (let i = 0; writing; i++) {
        const block = i % 2 ? "minecraft:stone" : "minecraft:glass";
        for (let x = 0; x < 256 && writing; x += 64) {
          await command(`service ${STATIC} command fill ${x} 100 ${(i * 16) % 240} ${x + 30} 120 ${((i * 16) % 240) + 15} ${block}`).catch(() => {});
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    })();
    let id: string;
    try {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      ({ id } = await backups.createServiceBackup(await disk.servicePlace(access, STATIC), owner));
      const made = await until("the backup's end", async () => {
        const now = await backup(id);
        return now.state !== "creating" && now;
      }, 5 * MINUTE);
      expect(made).toMatchObject({ state: "ready", saved: "saved", cut: 0, error: null });
    } finally {
      writing = false;
      await writer;
    }

    await backups.restoreNetworkBackup(access, id, owner);
    expect(await restored(id)).toMatchObject({ state: "done", started: true, error: null });
    await inPhase(STATIC, "running");
    // Every chunk of it is read again, and Paper has nothing to say about any.
    await command(`service ${STATIC} command execute if block 0 100 0 minecraft:stone run say whole`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(log()).not.toMatch(/corrupt|failed to (load|read) chunk|relocated|RegionFile.*(error|invalid)/i);
  }, 15 * MINUTE);

  it("W6: a player who comes while a backup is restored lands in the lobby, cannot be sent there, and can once it runs", async () => {
    const { id } = await backups.createServiceBackup(await disk.servicePlace(access, STATIC), owner);
    await until("the backup", async () => (await backup(id)).state === "ready", 5 * MINUTE);
    await backups.restoreNetworkBackup(access, id, owner);
    join(300);
    const there = await until("the player in the list", me, MINUTE);
    expect(there.server).toBe("Lobby-1");
    await until("the stop", async () => (await seen(STATIC))?.phase !== "running", 2 * MINUTE);
    expect(await codeOf(players.sendPlayer(access, owner, there.uniqueId, STATIC))).toBe("TARGET_UNAVAILABLE");
    expect(await restored(id)).toMatchObject({ state: "done", error: null });
    await inPhase(STATIC, "running");
    // It is "running" once CloudNet's Bridge says so, which is before it has booted: a proxy gives up on it after 5 s.
    await until("the boot's end", () => /Done \([\d.]+s\)!/.test(log()), 2 * MINUTE);
    await players.sendPlayer(access, owner, there.uniqueId, STATIC);
    await isOn(STATIC, MINUTE);

    // Restored again with the player on it: they are back in the lobby, not thrown out.
    await backups.restoreNetworkBackup(access, id, owner);
    await isOn("Lobby-1", 2 * MINUTE);
    expect(await restored(id)).toMatchObject({ state: "done", started: true, error: null });
    expect(botOut).not.toMatch(/kicked/);
  }, 15 * MINUTE);

  it("W7: while CloudNet itself starts anew the network is away with what was last known, and then back with nothing running", async () => {
    // The row before has just put it back and started it.
    await inPhase(STATIC, "running");
    const said: Pick<NetworkState, "stale" | "problem">[] = [];
    const phases = new Set<string>();
    let latest: NetworkState | null = null;
    const leave = states.watchNetworkState(NETWORK, (state) => {
      latest = state;
      for (const { name, phase } of state.services) phases.add(`${name} ${phase}`);
      const { stale, problem } = state;
      const last = said.at(-1);
      if (last?.stale !== stale || last?.problem !== problem) said.push({ stale, problem });
      // Never empty while nobody can say so.
      if (stale) expect(state.services.map((service) => service.name)).toContain("Lobby-1");
    });
    try {
      const { restartCloudnet } = await import("@/lib/nodes/cloudnet.service");
      await restartCloudnet(node, owner);
      await until("CloudNet away", () => said.some((one) => one.stale), MINUTE);
      await until("CloudNet back", () => latest !== null && !latest.stale && latest.problem === null, 4 * MINUTE);
    } finally {
      leave();
    }
    expect(said.filter((one) => one.stale).every((one) => one.problem !== null)).toBe(true);
    // CloudNet takes its services down with it: none is seen to start.
    expect([...phases].filter((one) => one.endsWith(" starting"))).toEqual([]);
    expect((await view.listNetworkServices(access)).services.map((one) => [one.name, one.phase, one.listed])).toEqual([[STATIC, "stopped", false]]);
    expect(await change(STATIC, "start")).toMatchObject({ outcome: "done", name: STATIC });
    await inPhase(STATIC, "running");
  }, 12 * MINUTE);

  it("W8: a server that still boots, which never ends by the signal, holds up a restart of CloudNet for minutes only", async () => {
    await command("create by Lobby 1 --start");
    await until("the boot", () => exec(MACHINE, "grep -q 'Preparing level' /opt/cloudnet/temp/services/Lobby-1_*/logs/latest.log").status === 0, 2 * MINUTE);
    const asked = Date.now();
    root("systemctl restart cloudnet", 10 * MINUTE);
    // What CloudNet's launcher gives it, and then what the unit gives the rest.
    expect(Date.now() - asked).toBeLessThan((30 + CLOUDNET_STOP_SECONDS + 15) * 1000);
    await until("CloudNet back", async () => {
      const state = await states.getNetworkState(NETWORK);
      return !state.stale && state.problem === null;
    }, 4 * MINUTE);
    expect((await view.listNetworkServices(access)).services.map((one) => one.name)).toEqual([STATIC]);
    // What the killed one left of its folder is no folder for good.
    expect(root("ls /opt/cloudnet/temp/services 2>/dev/null | wc -l")).toBe("0");
  }, 12 * MINUTE);
});
