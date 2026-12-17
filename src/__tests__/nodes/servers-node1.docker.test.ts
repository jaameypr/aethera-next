import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import os from "node:os";
import path from "node:path";
import { CA_FILE, NODE1, PANEL_PORT, REGISTRY, exec, execAsync, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import type { LogLine } from "@/host/types";
import { nodeMaker } from "./maker";

// Servers on a node, for real: the stand-in VM nodes-test-node1 with the
// runner built from this checkout, the panel's real handlers over https in
// this process, and a stand-in for the Minecraft image (nodes-test-mc, built
// in node1: it prints a log, listens on 25565, echoes console lines, and
// exits with 3 on SIGUSR1). Opt in; it needs Docker and takes minutes:
//
//   npx tsx src/__tests__/nodes/harness/cli.ts image   (after a change to the runner)
//   NODES_TEST_NODE1=1 npx vitest run src/__tests__/nodes/servers-node1.docker.test.ts
//
// One server of the real image itzg/minecraft-server as well, on request: it
// downloads the image and Minecraft and needs about 1.5 GB of free memory.
//
//   NODES_TEST_NODE1=1 NODES_TEST_ITZG=1 npx vitest run src/__tests__/nodes/servers-node1.docker.test.ts -t "real Minecraft"
//
// Files on the node as well: 200 MiB each way through the panel's https
// handlers with a broken connection on the way, paths that would leave a
// server's folder, and a server created from an uploaded modpack file.
//
// Backups of the node's server as well: made, analysed, restored, downloaded
// and deleted on the node by the runner image's own worker, and restored
// across hosts (node to this machine, this machine and an imported archive
// to the node) through the panel.
//
// Not here: a reboot of the node. The stand-in shares the kernel (and its
// boot id) with this machine; see the handoff for the steps on a real VM.

const ENABLED = process.env.NODES_TEST_NODE1 === "1";
const ITZG = process.env.NODES_TEST_ITZG === "1";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let sessions: typeof import("@/lib/nodes/sessions");
let outbox: typeof import("@/lib/nodes/outbox");
let presence: typeof import("@/lib/nodes/presence");
let limits: typeof import("@/lib/nodes/limits");
let identity: typeof import("@/lib/nodes/identity");
let streams: typeof import("@/lib/nodes/streams");
let alone: typeof import("@/lib/nodes/alone");
let hosts: typeof import("@/lib/hosts");
let servers: typeof import("@/lib/services/server.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let strategy: typeof import("@/lib/services/backup-strategy.service");
let backupService: typeof import("@/lib/services/backup.service");

const MiB = 1024 * 1024;
const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECT = "proj";
let nodeId = "";
let serverId = "";

const STAND_IN = String.raw`#!/bin/sh
echo "Starting stand-in server"
trap 'echo "Stopping stand-in server"; exit 0' TERM INT
trap 'echo "Stand-in server crashed"; exit 3' USR1
( while true; do echo stand-in | nc -l -p 25565 >/dev/null 2>&1; done ) &
exec 3<&0
{ while read -r line <&3; do echo "[stand-in] got: $line"; done; } &
echo 'Done (0.1s)! For help, type "help"'
while true; do sleep 1 & wait $!; done
`;

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const online = () => presence.isOnline(nodeId) && !presence.isFresh(nodeId);
const stored = async () => (await ServerModel.findById(serverId).lean())!;
const containerOf = async () => (await stored()).containerId!;
const inNode1 = (script: string) => exec(NODE1.name, script).out.trim();
const runningOnNode1 = (id: string) => inNode1(`docker inspect -f '{{.State.Running}}' ${id} 2>/dev/null`) === "true";
/** A crash inside the server: no "kill" event, as a real crash has none. */
const crash = (id: string) => inNode1(`docker exec ${id} kill -USR1 1; echo sent`);
/** Whether something on the harness network gets the stand-in's answer on node1's port. */
const reachable = (port: number) =>
  exec(REGISTRY.name, `nc -w 3 ${NODE1.ip} ${port} </dev/null 2>/dev/null`).out.includes("stand-in");
/**
 * What a Minecraft client sees in the server list: a status request
 * (handshake with next state 1, then the empty request), from another
 * machine on the network, to node1's address.
 */
const pingMinecraft = (port: number) =>
  exec(
    REGISTRY.name,
    String.raw`printf '\007\000\000\001x\143\335\001\001\000' | nc -w 5 ${NODE1.ip} ${port} 2>/dev/null`,
  ).out;

/** What a new panel process does not have. */
function forgetPanelMemory() {
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  limits.resetRateLimits();
  identity.forgetPanelIdentity();
  streams.forgetStreams();
  alone.forgetAutonomy();
  alone.forgetTaken();
}

describe.skipIf(!ENABLED)("servers on a node: the stand-in VM, against the panel over https", () => {
  beforeAll(async () => {
    harness = up();
    const built = exec(
      NODE1.name,
      [
        "mkdir -p /harness/mc && cd /harness/mc",
        `cat > run.sh <<'EOF'\n${STAND_IN}EOF`,
        "printf 'FROM alpine:3.20\\nCOPY run.sh /run.sh\\nRUN chmod +x /run.sh\\nENTRYPOINT [\"/run.sh\"]\\n' > Dockerfile",
        "docker build -q -t nodes-test-mc:stable . >/dev/null && echo built",
      ].join("\n"),
      { timeoutMs: 300_000 },
    );
    if (!built.out.includes("built")) throw new Error(`stand-in image: ${built.out}`);

    // The panel's own data folder: where an uploaded modpack file waits.
    process.env.AETHERA_DATA_DIR = await mkdtemp(path.join(os.tmpdir(), "nodes-test-panel-"));
    // The panel's own backups and worker: for servers on this machine.
    process.env.AETHERA_BACKUP_DIR = await mkdtemp(path.join(os.tmpdir(), "nodes-test-panel-backups-"));
    process.env.AETHERA_WORKER_SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    // The stand-in image is allowed on the panel and, by its own list, on node1.
    process.env.AETHERA_ALLOWED_IMAGES = "nodes-test-mc";
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    sessions = await import("@/lib/nodes/sessions");
    outbox = await import("@/lib/nodes/outbox");
    presence = await import("@/lib/nodes/presence");
    limits = await import("@/lib/nodes/limits");
    identity = await import("@/lib/nodes/identity");
    streams = await import("@/lib/nodes/streams");
    alone = await import("@/lib/nodes/alone");
    hosts = await import("@/lib/hosts");
    servers = await import("@/lib/services/server.service");
    ServerModel = (await import("@/lib/db/models/server")).ServerModel;
    ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
    BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
    AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
    strategy = await import("@/lib/services/backup-strategy.service");
    backupService = await import("@/lib/services/backup.service");
    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.create({ name: "Proj", key: PROJECT, owner: OWNER, members: [] });
    await (await import("@/lib/docker/event-listener")).listenToNodes();

    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: await runnerRoutes(),
    });
    await panel.start();

    const added = await nodes.addNode("node1", await nodeMaker());
    nodeId = added.nodeId;
    const command = `${setup.installCommand(harness.panelUrl, added.token)} --ca-cert ${CA_FILE} --allowed-images nodes-test-mc`;
    const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
    if (run.status !== 0) throw new Error(`install: ${run.out}`);
    await until("node1 online", online, 90_000);
    await nodes.updateNode(nodeId, { address: NODE1.ip }, OWNER);
  }, 40 * 60_000);

  afterAll(async () => {
    delete process.env.AETHERA_ALLOWED_IMAGES;
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    if (harness) {
      // The servers' containers and folders on node1, then node1 as a fresh VM.
      exec(NODE1.name, "docker ps -aq --filter label=aethera.type | xargs -r docker rm -f >/dev/null 2>&1; true");
      resetNode1();
    }
    await mongoose.disconnect();
    await mongo?.stop();
    if (process.env.AETHERA_DATA_DIR) await rm(process.env.AETHERA_DATA_DIR, { recursive: true, force: true });
    if (process.env.AETHERA_BACKUP_DIR) await rm(process.env.AETHERA_BACKUP_DIR, { recursive: true, force: true });
    delete process.env.AETHERA_DATA_DIR;
    delete process.env.AETHERA_BACKUP_DIR;
    delete process.env.AETHERA_WORKER_SCRIPT;
  }, 180_000);

  it("creates a server on the node that runs there and is reached at the node's address and port", async () => {
    const choices = await nodes.hostsOpenTo(PROJECT);
    expect(choices.find((h) => h.id === nodeId)).toMatchObject({ online: true, address: NODE1.ip });

    const server = await servers.createServer(
      PROJECT,
      {
        name: "Survival",
        identifier: "survival",
        runtime: "minecraft",
        image: "nodes-test-mc",
        tag: "stable",
        port: 25565,
        memory: 512,
        version: "1.21.4",
        env: { CF_API_KEY: "key-for-modpacks" },
        host: nodeId,
      },
      OWNER,
    );
    serverId = server._id.toString();
    expect(server.host).toBe(nodeId);
    // Its folder is on node1, under the runner's data folder.
    expect(inNode1("ls /home/.aethera/run")).toContain("survival");

    await servers.startServer(serverId, OWNER);
    expect((await stored()).status).toBe("running");
    const id = await containerOf();
    expect(runningOnNode1(id)).toBe(true);
    const env = inNode1(`docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${id}`);
    expect(env).toContain("CF_API_KEY=key-for-modpacks");
    // What the runner says it was given: without what its image sets
    // (alpine's PATH), and nothing in it the panel drops.
    const given = await hosts.hostFor({ host: nodeId }).containers.givenEnv(id);
    expect(given).toContain("CF_API_KEY=key-for-modpacks");
    expect(env).toMatch(/^PATH=/m);
    expect(given!.some((entry) => entry.startsWith("PATH="))).toBe(false);
    expect((await servers.getServerStatus(serverId)).envOutdated).toBe(false);
    await until("the port answers", () => reachable(25565), 30_000);
  }, 180_000);

  it("has its console, log and metrics live", async () => {
    const host = hosts.hostFor({ host: nodeId });
    const id = await containerOf();
    const lines: LogLine[] = [];
    const logs = await host.containers.followLogs(id, { tail: 20 }, { onLine: (l) => lines.push(l), onEnd: () => {} });
    let samples = 0;
    const metrics = await host.containers.followMetrics(id, {
      onMetrics: () => samples++,
      onError: () => {},
      onEnd: () => {},
    });
    try {
      await until("the log so far", () => lines.some((l) => l.message.includes("Done (")), 30_000);
      await servers.sendConsoleCommand(serverId, "say hello from the panel");
      await until("the console line", () => lines.some((l) => l.message.includes("got: say hello from the panel")), 30_000);
      await until("metrics", () => samples >= 2, 30_000);
      const tail = await servers.fetchLogs(serverId, 50);
      expect(JSON.stringify(tail)).toContain("got: say hello from the panel");
    } finally {
      logs.stop();
      metrics.stop();
    }
  }, 120_000);

  it("gives no second server a port in use on the node, a server's or the node's own", async () => {
    const make = (identifier: string, port: number) =>
      servers.createServer(
        PROJECT,
        { name: identifier, identifier, runtime: "minecraft", image: "nodes-test-mc", tag: "stable", port, memory: 512, host: nodeId },
        OWNER,
      );
    await expect(make("second", 25565)).rejects.toMatchObject({ code: "PORT_IN_USE" });
    // A program of the node holds 25600.
    inNode1("(nohup sh -c 'while true; do nc -l -p 25600 >/dev/null 2>&1; done' >/dev/null 2>&1 &) ; sleep 1; echo ok");
    try {
      await expect(make("third", 25600)).rejects.toMatchObject({ code: "PORT_IN_USE" });
    } finally {
      inNode1("pkill -f 'nc -l -p 25600'; true");
    }
  }, 120_000);

  it("stops a server that crashes three times in a row, by the panel's rule", async () => {
    for (let i = 1; i <= 3; i++) {
      const id = await containerOf();
      await until(`running before crash ${i}`, () => runningOnNode1(id), 60_000);
      crash(id);
      await until(`crash ${i} seen`, async () => ((await stored()).crash?.count ?? 0) >= i, 60_000);
    }
    await until("halted", async () => (await stored()).crash?.halted === true, 60_000);
    expect((await stored()).status).toBe("error");
    await until("stopped on node1", () => !runningOnNode1(inNode1(`docker ps -aq --filter label=aethera.identifier=survival`)), 60_000);
  }, 300_000);

  it("keeps a server running when the panel stops, and the node stops a crash loop alone and says so after", async () => {
    await servers.startServer(serverId, OWNER);
    const id = await containerOf();
    await until("running", () => runningOnNode1(id), 60_000);

    await panel.stop();
    forgetPanelMemory();
    await new Promise((r) => setTimeout(r, 10_000));
    expect(runningOnNode1(id)).toBe(true);
    expect(reachable(25565)).toBe(true);

    for (let i = 1; i <= 3; i++) {
      await until(`running before crash ${i}`, () => runningOnNode1(id), 60_000);
      crash(id);
      await new Promise((r) => setTimeout(r, 1_500));
    }
    await until("stopped by the node", () => !runningOnNode1(id), 60_000);

    await panel.start();
    await until("node1 back", online, 90_000);
    await until("the report taken", async () => (await stored()).crash?.halted === true && (await stored()).status === "error", 60_000);
    expect((await stored()).containerStatus).toMatch(/stopped by the node/);
    expect(await ProjectLogModel.exists({ action: "SERVER_HALTED_BY_NODE" })).toBeTruthy();
  }, 400_000);

  it("shows a server of a node that is away as unreachable, keeps its status, and refuses actions", async () => {
    await servers.startServer(serverId, OWNER);
    await until("running", async () => (await stored()).status === "running", 60_000);

    inNode1("docker stop aethera-runner >/dev/null; echo stopped");
    await until("node1 offline", () => !presence.isOnline(nodeId), 120_000);
    expect(await servers.getServerStatus(serverId)).toMatchObject({ status: "running", hostReachable: false });
    await expect(servers.beginStopServer(serverId, OWNER)).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect((await stored()).status).toBe("running");

    inNode1("docker start aethera-runner >/dev/null; echo started");
    await until("node1 back", online, 120_000);
    expect(await servers.getServerStatus(serverId)).toMatchObject({ status: "running", hostReachable: true });
    await servers.stopServer(serverId, OWNER);
    expect((await stored()).status).toBe("stopped");
  }, 400_000);

  const DATA = "/home/.aethera/run";
  const survival = () => ({ id: serverId, projectKey: PROJECT, identifier: "survival" });
  const piece = (method: string, index: number) => (m: string, p: string) =>
    m === method && new RegExp(`^/api/runner/bulk/[^/]+/${index}$`).test(p);

  it("moves 200 MiB to a server on the node and back, whole, with a broken connection each way", async () => {
    const host = hosts.hostFor({ host: nodeId });
    const SIZE = 200 * MiB;
    const block = randomBytes(MiB);
    const sent = createHash("sha256");
    let made = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (made >= SIZE) return controller.close();
        const chunk = Buffer.from(block);
        chunk.writeUInt32BE(made / MiB, 0);
        made += chunk.byteLength;
        sent.update(chunk);
        controller.enqueue(chunk);
      },
    });
    // To the node: a piece lost before the panel sees the request, another
    // after the panel handed it out.
    panel.cutOnce(piece("GET", 3), "before");
    panel.cutOnce(piece("GET", 7), "after");
    await host.files.uploadStream(survival(), "big.bin", source);
    const sum = sent.digest("hex");
    expect(panel.cutsLeft).toBe(0);
    expect(inNode1(`sha256sum ${DATA}/proj-survival/big.bin | cut -d' ' -f1`)).toBe(sum);

    // From the node: a piece lost before the panel takes it, another after.
    panel.cutOnce(piece("PUT", 5), "before");
    panel.cutOnce(piece("PUT", 11), "after");
    const down = await host.files.download(survival(), "big.bin");
    expect(down).toMatchObject({ filename: "big.bin", size: SIZE });
    const got = createHash("sha256");
    let bytes = 0;
    const reader = down.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got.update(value);
      bytes += value.byteLength;
    }
    expect(panel.cutsLeft).toBe(0);
    expect(bytes).toBe(SIZE);
    expect(got.digest("hex")).toBe(sum);
    await host.files.remove(survival(), "big.bin");
  }, 15 * 60_000);

  it("changes the players of a server on the node, stopped through its files and running through its console", async () => {
    const players = await import("@/lib/services/minecraft-players.service");
    inNode1(`echo '[{"uuid":"u-alice","name":"Alice"},{"uuid":"u-bob","name":"Bob"}]' > ${DATA}/proj-survival/whitelist.json; echo ok`);
    expect((await players.listPlayers(serverId)).whitelist.map((p) => p.name)).toEqual(["Alice", "Bob"]);
    await players.removeWhitelist(serverId, "Bob");
    expect(JSON.parse(inNode1(`cat ${DATA}/proj-survival/whitelist.json`))).toEqual([{ uuid: "u-alice", name: "Alice" }]);

    await servers.startServer(serverId, OWNER);
    await until("running", async () => (await stored()).status === "running", 60_000);
    await players.addWhitelist(serverId, "Carol");
    await until(
      "the console line reached the server",
      async () => JSON.stringify(await servers.fetchLogs(serverId, 50)).includes("got: whitelist add Carol"),
      30_000,
    );
    await servers.stopServer(serverId, OWNER);
  }, 180_000);

  it("refuses, on the node, every path that leaves the server's folder", async () => {
    const host = hosts.hostFor({ host: nodeId });
    // Next to the server's folder, in the runner's data folder: what a path
    // out of it would reach.
    inNode1(
      [
        `mkdir -p ${DATA}/outside && echo secret > ${DATA}/outside/secret.txt`,
        `cd ${DATA}/proj-survival && echo 'a = 1' > a.toml`,
        `ln -sfn ${DATA}/outside linked && ln -sfn ${DATA}/outside/secret.txt link.txt && ln -sfn /etc etc`,
        "echo ok",
      ].join(" && "),
    );
    const ref = survival();
    for (const [what, call] of [
      ["up and out", () => host.files.read(ref, "../outside/secret.txt")],
      ["up and out on the way", () => host.files.read(ref, "config/../../outside/secret.txt")],
      ["an absolute path", () => host.files.read(ref, `${DATA}/outside/secret.txt`)],
      ["/etc/passwd", () => host.files.read(ref, "/etc/passwd")],
      ["a link to a file", () => host.files.read(ref, "link.txt")],
      ["through a link to a folder", () => host.files.read(ref, "linked/secret.txt")],
      ["through a link out of the machine's folders", () => host.files.read(ref, "etc/passwd")],
      ["a write through a link", () => host.files.write(ref, "linked/new.txt", "mine")],
      ["a write up and out", () => host.files.write(ref, "../outside/new.txt", "mine")],
      ["an upload through a link", () => host.files.upload(ref, "linked/new.bin", new Uint8Array([1, 2]))],
      ["a download of a link", () => host.files.download(ref, "link.txt")],
      ["a zip of a link", () => host.files.downloadZip(ref, "linked")],
      ["a move out", () => host.files.move(ref, "a.toml", "../outside/a.toml")],
      ["a move in from outside", () => host.files.move(ref, "linked/secret.txt", "stolen.txt")],
      ["a removal through a link", () => host.files.remove(ref, "linked/secret.txt")],
    ] as const) {
      await expect(call(), what).rejects.toThrow();
    }
    expect(inNode1(`cat ${DATA}/outside/secret.txt`)).toBe("secret");
    expect(inNode1(`ls ${DATA}/outside`)).toBe("secret.txt");
    expect(inNode1(`ls ${DATA}/proj-survival/stolen.txt 2>&1 || true`)).toContain("No such file");
    expect(inNode1(`cat ${DATA}/proj-survival/a.toml`)).toBe("a = 1");
    // The links are listed as what they are, and their targets are not.
    const tree = await host.files.tree(ref);
    expect(tree.find((n) => n.name === "linked")).toMatchObject({ isDirectory: false });
    expect(JSON.stringify(tree)).not.toContain("secret");
    inNode1(`rm -rf ${DATA}/outside ${DATA}/proj-survival/linked ${DATA}/proj-survival/link.txt ${DATA}/proj-survival/etc; echo ok`);
  }, 120_000);

  it("creates a server on the node from an uploaded modpack file, which starts with the pack in its folder", async () => {
    const UPLOAD_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const pack = randomBytes(20 * MiB + 5);
    const file = path.join(process.env.AETHERA_DATA_DIR!, ".mrpack-uploads", `pack-${OWNER}-${UPLOAD_ID}.mrpack`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, pack);
    // The connection breaks once as the node fetches the pack.
    panel.cutOnce(piece("GET", 1), "after");
    const packed = await servers.createServer(
      PROJECT,
      {
        name: "Packed",
        identifier: "packed",
        runtime: "minecraft",
        image: "nodes-test-mc",
        tag: "stable",
        port: 25571,
        memory: 512,
        version: "1.21.4",
        serverType: "modrinth",
        packSource: "modrinth",
        packReference: { mrpackUploadId: UPLOAD_ID, mrpackUrl: "/data/pack.mrpack" },
        host: nodeId,
      } as Parameters<typeof servers.createServer>[1],
      OWNER,
    );
    expect(panel.cutsLeft).toBe(0);
    expect(inNode1(`sha256sum ${DATA}/proj-packed/pack.mrpack | cut -d' ' -f1`)).toBe(createHash("sha256").update(pack).digest("hex"));
    await expect(stat(file)).rejects.toThrow();

    const id = packed._id.toString();
    await servers.startServer(id, OWNER);
    const container = (await ServerModel.findById(id).lean())!.containerId!;
    expect(runningOnNode1(container)).toBe(true);
    // The image finds the pack where it looks for it.
    expect(inNode1(`docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${container}`)).toContain(
      "MODRINTH_MODPACK=/data/pack.mrpack",
    );
    expect(inNode1(`docker exec ${container} sha256sum /data/pack.mrpack | cut -d' ' -f1`)).toBe(
      createHash("sha256").update(pack).digest("hex"),
    );
    await servers.stopServer(id, OWNER);
  }, 300_000);

  const BACKUPS = "/home/.aethera/backup";
  const onNode1 = (file: string) => inNode1(`cat ${DATA}/proj-survival/${file} 2>&1`);
  const sumOnNode1 = (file: string) => inNode1(`sha256sum ${file} | cut -d' ' -f1`);

  async function ended<T>(what: string, find: () => Promise<T | null>, timeoutMs = 300_000): Promise<T> {
    let found: T | null = null;
    await until(what, async () => (found = await find()) !== null, timeoutMs);
    return found!;
  }
  const backupEnded = (id: string) =>
    ended(`backup ${id}`, async () => {
      const b = await BackupModel.findById(id).lean();
      return b && (b.status === "completed" || b.status === "failed") ? b : null;
    });
  const jobEnded = (id: string) =>
    ended(`job ${id}`, async () => {
      const j = await AsyncJobModel.findById(id).lean();
      return j && (j.status === "done" || j.status === "error") ? j : null;
    });
  async function madeBackup(id: string) {
    const started = await strategy.createBackupWithStrategy(id, ["world", "config"], OWNER);
    return backupEnded(started._id.toString());
  }
  async function restored(backupId: string, into: string) {
    const job = await strategy.restoreBackupViaWorker(backupId, into, ["world"], OWNER);
    return jobEnded(job._id.toString());
  }
  /** A server on this machine: its record and its folder in the panel's data folder. */
  async function localServer(identifier: string, files: Record<string, string | Buffer>) {
    const dir = path.join(process.env.AETHERA_DATA_DIR!, `${PROJECT}-${identifier}`);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    const server = await ServerModel.create({
      name: identifier,
      projectKey: PROJECT,
      identifier,
      runtime: "minecraft",
      image: "nodes-test-mc",
      tag: "stable",
      port: 26000,
      memory: 512,
      status: "stopped",
    });
    return { id: server._id.toString(), dir };
  }

  it("makes, analyses, restores, downloads and deletes a backup on the node, which never lies on the panel", async () => {
    if ((await stored()).status !== "stopped") await servers.stopServer(serverId, OWNER);
    // A world of more than one piece, which does not pack small.
    inNode1(`mkdir -p ${DATA}/proj-survival/world && echo level-1 > ${DATA}/proj-survival/world/level.dat && echo ok`);
    await execAsync(NODE1.name, `head -c ${20 * MiB} /dev/urandom > ${DATA}/proj-survival/world/region.mca && echo ok`);
    const regionSum = sumOnNode1(`${DATA}/proj-survival/world/region.mca`);

    const backup = await madeBackup(serverId);
    expect(backup).toMatchObject({ status: "completed", host: nodeId, path: `${serverId}/${backup.filename}` });
    const archive = `${BACKUPS}/${serverId}/${backup.filename}`;
    expect(inNode1(`ls ${BACKUPS}/${serverId}`)).toContain(backup.filename);
    expect(Number(inNode1(`stat -c %s ${archive}`))).toBe(backup.size);
    // Nothing of it on the panel's machine.
    expect(await readdir(process.env.AETHERA_BACKUP_DIR!, { recursive: true })).toEqual([]);

    const parts = await backupService.describeBackupComponents(backup._id.toString());
    expect(JSON.stringify(parts)).toContain("world");

    inNode1(`echo level-2 > ${DATA}/proj-survival/world/level.dat && rm ${DATA}/proj-survival/world/region.mca && echo ok`);
    expect((await restored(backup._id.toString(), serverId)).status).toBe("done");
    expect(onNode1("world/level.dat")).toBe("level-1");
    expect(sumOnNode1(`${DATA}/proj-survival/world/region.mca`)).toBe(regionSum);

    // The download comes through the panel, a connection broken on the way.
    panel.cutOnce(piece("PUT", 1), "before");
    const down = await backupService.openBackupDownload(backup._id.toString(), OWNER);
    expect(down).toMatchObject({ filename: backup.filename, size: backup.size });
    const got = createHash("sha256");
    for await (const chunk of down.stream as unknown as AsyncIterable<Uint8Array>) got.update(chunk);
    expect(panel.cutsLeft).toBe(0);
    expect(got.digest("hex")).toBe(sumOnNode1(archive));

    await backupService.deleteBackup(backup._id.toString(), OWNER);
    expect(inNode1(`ls ${archive} 2>&1 || true`)).toContain("No such file");
    expect(await BackupModel.countDocuments({ _id: backup._id })).toBe(0);
  }, 15 * 60_000);

  it("restores a node's backup on this machine, and one of this machine and an imported archive on the node", async () => {
    inNode1(`echo from-node > ${DATA}/proj-survival/world/level.dat && echo ok`);
    const fromNode = await madeBackup(serverId);
    const here = await localServer("here", { "world/level.dat": "from-here", "server.properties": "motd=here" });
    try {
      // Node to this machine.
      expect((await restored(fromNode._id.toString(), here.id)).status).toBe("done");
      expect(await readFile(path.join(here.dir, "world/level.dat"), "utf8")).toBe("from-node\n");

      // This machine to the node.
      await writeFile(path.join(here.dir, "world/level.dat"), "from-here");
      const fromHere = await madeBackup(here.id);
      expect(fromHere).toMatchObject({ status: "completed" });
      expect(fromHere.host).toBeUndefined();
      expect((await restored(fromHere._id.toString(), serverId)).status).toBe("done");
      expect(onNode1("world/level.dat")).toBe("from-here");

      // An imported archive, in the panel's storage, to the node.
      const file = path.join(process.env.AETHERA_BACKUP_DIR!, "imports", "imported.tar.gz");
      await mkdir(path.dirname(file), { recursive: true });
      const pack = tar.pack();
      pack.entry({ name: "world/level.dat" }, "imported");
      pack.finalize();
      await pipeline(pack, createGzip(), createWriteStream(file));
      const imported = await BackupModel.create({
        serverId: "000000000000000000000000",
        name: "imported",
        filename: "imported.tar.gz",
        path: file,
        size: (await stat(file)).size,
        components: ["world"],
        status: "completed",
        strategy: "import",
        createdBy: OWNER,
      });
      expect((await restored(imported._id.toString(), serverId)).status).toBe("done");
      expect(onNode1("world/level.dat")).toBe("imported");

      // The copies the restores were made from are gone from the node.
      expect(inNode1(`ls -A ${BACKUPS}/restores 2>/dev/null; true`)).toBe("");
    } finally {
      await ServerModel.deleteOne({ _id: here.id });
      await rm(here.dir, { recursive: true, force: true });
    }
  }, 15 * 60_000);

  it("keeps a node's backups listed while the node is away, and refuses what would need it", async () => {
    const backup = await madeBackup(serverId);
    inNode1("docker stop aethera-runner >/dev/null; echo stopped");
    try {
      await until("node1 offline", () => !presence.isOnline(nodeId), 120_000);
      const { withNodes } = await import("@/lib/services/backup-nodes");
      const [listed] = await withNodes(
        (await backupService.listBackups(serverId)).filter((b) => b._id.toString() === backup._id.toString()),
      );
      expect(listed.node).toEqual({ name: "node1", reachable: false, removed: false });
      for (const call of [
        () => backupService.openBackupDownload(backup._id.toString(), OWNER),
        () => backupService.describeBackupComponents(backup._id.toString()),
        () => backupService.deleteBackup(backup._id.toString(), OWNER),
        () => strategy.restoreBackupViaWorker(backup._id.toString(), serverId, ["world"], OWNER),
        () => strategy.createBackupWithStrategy(serverId, ["world"], OWNER),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
      }
      expect(await BackupModel.countDocuments({ _id: backup._id })).toBe(1);
    } finally {
      inNode1("docker start aethera-runner >/dev/null; echo started");
      await until("node1 back", online, 120_000);
    }
    expect(inNode1(`ls ${BACKUPS}/${serverId}`)).toContain(backup.filename);
  }, 400_000);

  // The backup worker on node1, by its command line (the runner's child). A
  // frozen worker keeps its job under way there for as long as the test needs.
  const WORKER_PIDS = "grep -l 'backup-[w]orker' /proc/[0-9]*/cmdline 2>/dev/null | cut -d/ -f3 | tr '\n' ' '";
  /** Stops the next backup worker that starts on node1 as soon as it is there; started before its job. */
  function freezeNextWorker(): Promise<string> {
    return execAsync(
      NODE1.name,
      `for i in $(seq 1 6000); do p=$(${WORKER_PIDS}); if [ -n "$p" ]; then kill -STOP $p; echo "frozen $p"; exit 0; fi; sleep 0.01; done; echo "no worker"`,
      { timeoutMs: 180_000 },
    ).then((r) => r.out);
  }
  /** A world large enough that its backup and restore take seconds, not milliseconds. */
  const largeWorld = () =>
    execAsync(NODE1.name, `mkdir -p ${DATA}/proj-survival/world && head -c ${200 * MiB} /dev/urandom > ${DATA}/proj-survival/world/region-large.mca && echo ok`);
  const thawWorker = () => inNode1(`pids=$(${WORKER_PIDS}); [ -n "$pids" ] && kill -CONT $pids; echo thawed`);
  /** node1 goes away: its runner is frozen, and the panel sees it offline. */
  async function node1Away() {
    inNode1("docker pause aethera-runner >/dev/null; echo paused");
    await until("node1 offline", () => !presence.isOnline(nodeId), 120_000);
  }
  const node1Back = () => inNode1("docker unpause aethera-runner >/dev/null 2>&1; echo unpaused");

  it("keeps a server whose restore goes on while its node is away held back on both sides, and gives it free after", async () => {
    const restores = await import("@/lib/services/server-restore");
    const jobs = await import("@/lib/workers/backup-runner");
    (await import("@/lib/services/backup-settle")).settleTiming.retryMs = 2_000;
    if ((await stored()).status !== "stopped") await servers.stopServer(serverId, OWNER);
    inNode1(`mkdir -p ${DATA}/proj-survival/world && echo level-1 > ${DATA}/proj-survival/world/level.dat && echo ok`);
    await largeWorld();
    const backup = await madeBackup(serverId);
    expect(backup.status).toBe("completed");
    inNode1(`echo level-2 > ${DATA}/proj-survival/world/level.dat && echo ok`);

    const frozen = freezeNextWorker();
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), serverId, ["world"], OWNER);
    try {
      expect(await frozen).toMatch(/^frozen/);
      await node1Away();
      const failed = await jobEnded(job._id.toString());
      expect(failed.status).toBe("error");
      expect(failed.error).toMatch(/may be partly restored/);
      expect((await stored()).restoringSince).toBeTruthy();

      // The panel restarts meanwhile: what it held in memory is gone.
      await panel.stop();
      forgetPanelMemory();
      restores.forgetHeldRestores();
      await jobs.resetStuckJobs();
      await panel.start();
      expect((await stored()).restoringSince).toBeTruthy();

      // node1 is back, its restore still under way: held back by the panel and by the runner.
      node1Back();
      await until("node1 back", online, 120_000);
      await new Promise((r) => setTimeout(r, 5_000));
      expect((await stored()).restoringSince).toBeTruthy();
      await expect(servers.startServer(serverId, OWNER)).rejects.toThrow(restores.RESTORE_IN_PROGRESS);
      // The runner holds back a container of that server too, whoever asks to start it
      // (a stopped server has none: one with its labels stands in for it).
      const stray = inNode1(
        `docker create -q --label aethera.type=minecraft --label aethera.project=${PROJECT} --label aethera.identifier=survival nodes-test-mc:stable`,
      );
      try {
        await expect(hosts.hostFor({ host: nodeId }).containers.start(stray)).rejects.toMatchObject({
          message: expect.stringMatching(/being restored/),
        });
        expect(runningOnNode1(stray)).toBe(false);
      } finally {
        inNode1(`docker rm -f ${stray} >/dev/null; echo removed`);
      }
    } finally {
      thawWorker();
      node1Back();
    }

    // The restore ends there: the server is given free, and its world is the backup's.
    await until("the server given free", async () => !(await stored()).restoringSince, 120_000);
    expect(onNode1("world/level.dat")).toBe("level-1");
    await servers.startServer(serverId, OWNER);
    await until("running", async () => (await stored()).status === "running", 60_000);
    await servers.stopServer(serverId, OWNER);
  }, 15 * 60_000);

  it("turns autosave back on and removes what a backup left once its node is back from being away during the backup", async () => {
    (await import("@/lib/services/backup-settle")).settleTiming.retryMs = 2_000;
    await servers.startServer(serverId, OWNER);
    await until("running", async () => (await stored()).status === "running", 60_000);

    await largeWorld();
    const frozen = freezeNextWorker();
    const started = await strategy.createBackupWithStrategy(serverId, ["world"], OWNER);
    let filename = "";
    try {
      expect(await frozen).toMatch(/^frozen/);
      await node1Away();
      const failed = await backupEnded(started._id.toString());
      filename = failed.filename;
      expect(failed.status).toBe("failed");
      expect(failed.archiveLeft).toBe(true);
      await until("save-on tried", async () => (await BackupModel.findById(started._id).lean())?.saveOffIssued === true, 30_000);
    } finally {
      thawWorker();
      node1Back();
    }

    await until("node1 back", online, 120_000);
    await until("autosave on again", async () => (await BackupModel.findById(started._id).lean())?.saveOffIssued === false, 120_000);
    await until("what it left removed", async () => !(await BackupModel.findById(started._id).lean())?.archiveLeft, 120_000);
    expect(inNode1(`ls ${BACKUPS}/${serverId}`)).not.toContain(filename);
    expect(JSON.stringify(await servers.fetchLogs(serverId, 200))).toContain("save-on");
    await servers.stopServer(serverId, OWNER);
  }, 15 * 60_000);

  it.skipIf(!ITZG)("runs the real Minecraft image on the node, answering a client at the node's address", async () => {
    const real = await servers.createServer(
      PROJECT,
      {
        name: "Real",
        identifier: "real",
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "java21",
        port: 25570,
        memory: 1024,
        version: "1.21.4",
        host: nodeId,
      },
      OWNER,
    );
    const id = real._id.toString();
    await servers.startServer(id, OWNER);
    await until(
      "Minecraft is up",
      async () => JSON.stringify(await servers.fetchLogs(id, 200)).includes("Done ("),
      12 * 60_000,
    );
    expect(pingMinecraft(25570)).toContain('"name":"1.21.4"');
    // The server wrote its files into its own folder on node1.
    expect(inNode1("ls /home/.aethera/run/*real*/")).toContain("server.properties");
    await servers.stopServer(id, OWNER);
    expect((await ServerModel.findById(id).lean())!.status).toBe("stopped");
  }, 15 * 60_000);
});
