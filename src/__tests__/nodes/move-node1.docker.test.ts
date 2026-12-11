import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CA_FILE, NODE1, PANEL_PORT, docker, exec, execAsync, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";

// Moving a server for real (design 6.7): the stand-in VM nodes-test-node1
// with the runner built from this checkout, the panel's real handlers over
// https in this process, and this machine as the other host. A server with
// its folder (64 MiB and a few small files) and a backup made by the node's
// own worker goes from node1 to this machine and back, with a connection
// broken on the way each time, is compared by checksum on both sides, and is
// started on node1 again afterwards. Opt in; it needs Docker and takes minutes:
//
//   npx tsx src/__tests__/nodes/harness/cli.ts image   (after a change to the runner)
//   NODES_TEST_NODE1=1 npx vitest run src/__tests__/nodes/move-node1.docker.test.ts
//
// A routed server's move is the last case: node1 routes under node1.test and
// this machine never routes (it has no players' domain, and no aethera-router
// is made here at any point). A routed stand-in (the fixture in
// ../host/fixtures/stand-in-server) answers on node1 as <name>.node1.test,
// moves here with a port of its own, is out of node1's routes and published on
// that port here, and going back gives it its name on node1 again.
//
// Not here: a running server moved and started on its target. The harness
// has one node, and this machine's Docker is not the test's to start a
// server's container on (it is shared). move-server.test covers that with
// runners in one process.

const ENABLED = process.env.NODES_TEST_NODE1 === "1";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let presence: typeof import("@/lib/nodes/presence");
let outbox: typeof import("@/lib/nodes/outbox");
let servers: typeof import("@/lib/services/server.service");
let strategy: typeof import("@/lib/services/backup-strategy.service");
let moves: typeof import("@/lib/services/server-move.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let ServerMoveModel: typeof import("@/lib/db/models/server-move").ServerMoveModel;

const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECT = "proj";
const DATA = "/home/.aethera/run";
const STAND_IN_DIR = path.resolve(__dirname, "../host/fixtures/stand-in-server");
const LOCAL_PORT = 25580;
const NODE1_DOMAIN = "node1.test";
const ROUTING_SUBNET = "10.213.0.0/16";
const BACKUPS = "/home/.aethera/backup";
let nodeId = "";
let serverId = "";

const STAND_IN = String.raw`#!/bin/sh
echo "Starting stand-in server"
trap 'echo "Stopping stand-in server"; exit 0' TERM INT
( while true; do echo stand-in | nc -l -p 25565 >/dev/null 2>&1; done ) &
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

const inNode1 = (script: string) => exec(NODE1.name, script).out.trim();
const online = () => presence.isOnline(nodeId) && !presence.isFresh(nodeId);
const stored = async () => (await ServerModel.findById(serverId).lean())!;
const piece = (method: string) => (m: string, p: string) => m === method && /^\/api\/runner\/bulk\/[^/]+\/2$/.test(p);

/**
 * Every file of a folder on node1 with its SHA-256, by its path in the
 * folder. The move's mark at the top (`.aethera-move`) is left out: it is
 * the move's, written before the listing and copied with the folder.
 */
function treeOnNode1(dir: string): string {
  return inNode1(
    `cd '${dir}' && find . -type f ! -path ./.aethera-move -exec sha256sum {} + | sed 's#  \\./#  #' | sort -k2`,
  );
}

/** The same for a folder on this machine, in the same form. */
async function treeHere(dir: string): Promise<string> {
  const lines: string[] = [];
  const walk = async (at: string, rel: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (!rel && entry.name === ".aethera-move") continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(at, entry.name), r);
      else lines.push(`${createHash("sha256").update(await readFile(path.join(at, entry.name))).digest("hex")}  ${r}`);
    }
  };
  await walk(dir, "");
  return lines.sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : a.slice(66) > b.slice(66) ? 1 : 0)).join("\n");
}

async function sha256Here(file: string): Promise<string> {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

async function moveEnded(): Promise<NonNullable<Awaited<ReturnType<typeof latest>>>> {
  let move: Awaited<ReturnType<typeof latest>> = null;
  await until(
    "the move",
    async () => {
      move = await latest();
      return !!move && !["moving", "reverting", "confirming"].includes(move.state);
    },
    15 * 60_000,
  );
  return move!;
}

const latest = () => ServerMoveModel.findOne({ serverId }).sort({ createdAt: -1 }).lean();
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

describe.skipIf(!ENABLED)("moving a server between node1 and this machine, over https", () => {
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

    process.env.AETHERA_DATA_DIR = await mkdtemp(path.join(os.tmpdir(), "nodes-test-panel-"));
    process.env.AETHERA_BACKUP_DIR = await mkdtemp(path.join(os.tmpdir(), "nodes-test-panel-backups-"));
    process.env.AETHERA_WORKER_SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    process.env.AETHERA_ALLOWED_IMAGES = "nodes-test-mc";
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    presence = await import("@/lib/nodes/presence");
    outbox = await import("@/lib/nodes/outbox");
    servers = await import("@/lib/services/server.service");
    strategy = await import("@/lib/services/backup-strategy.service");
    moves = await import("@/lib/services/server-move.service");
    ServerModel = (await import("@/lib/db/models/server")).ServerModel;
    BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
    ServerMoveModel = (await import("@/lib/db/models/server-move")).ServerMoveModel;
    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.create({ name: "Proj", key: PROJECT, owner: OWNER, members: [] });
    await (await import("@/lib/docker/event-listener")).listenToNodes();
    moves.moveTiming.startTimeoutMs = 120_000;

    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: await runnerRoutes(),
    });
    await panel.start();

    const added = await nodes.addNode("node1", OWNER);
    nodeId = added.nodeId;
    const command = `${setup.installCommand(harness.panelUrl, added.token)} --ca-cert ${CA_FILE} --allowed-images nodes-test-mc --routing-subnet ${ROUTING_SUBNET}`;
    const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
    if (run.status !== 0) throw new Error(`install: ${run.out}`);
    await until("node1 online", online, 90_000);
    await nodes.updateNode(nodeId, { address: NODE1.ip }, OWNER);

    // The server on node1, started once (its folder as the game left it), with
    // a world of its own and a backup made there.
    const server = await servers.createServer(
      PROJECT,
      { name: "Mover", identifier: "mover", runtime: "minecraft", image: "nodes-test-mc", tag: "stable", port: 25565, memory: 512, host: nodeId },
      OWNER,
    );
    serverId = server._id.toString();
    await servers.startServer(serverId, OWNER);
    await servers.stopServer(serverId, OWNER);
    inNode1(
      [
        `cd ${DATA}/proj-mover`,
        "mkdir -p world/region 'Ordner mit Leerzeichen'",
        "head -c 67108864 /dev/urandom > world/region/r.0.0.mca",
        "echo 'level-name=world' > server.properties",
        "echo 'ü' > 'Ordner mit Leerzeichen/Datei ä.txt'",
        "chown -R 1000:1000 .",
        "echo ok",
      ].join(" && "),
    );
    const started = await strategy.createBackupWithStrategy(serverId, ["world"], OWNER);
    await until(
      "the backup",
      async () => (await BackupModel.findById(started._id).lean())?.status === "completed",
      300_000,
    );
  }, 40 * 60_000);

  afterAll(async () => {
    delete process.env.AETHERA_ALLOWED_IMAGES;
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    if (harness) {
      exec(NODE1.name, "docker ps -aq --filter label=aethera.type | xargs -r docker rm -f >/dev/null 2>&1; true");
      resetNode1();
    }
    await mongoose.disconnect();
    await mongo?.stop();
    for (const dir of [process.env.AETHERA_DATA_DIR, process.env.AETHERA_BACKUP_DIR]) {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
    delete process.env.AETHERA_DATA_DIR;
    delete process.env.AETHERA_BACKUP_DIR;
    delete process.env.AETHERA_WORKER_SCRIPT;
  }, 180_000);

  it("moves the server from node1 to this machine: the same files and backup, node1's copy kept until confirmed", async () => {
    const before = treeOnNode1(`${DATA}/proj-mover`);
    expect(before).toContain("world/region/r.0.0.mca");
    const backup = (await BackupModel.findOne({ serverId }).lean())!;
    const archiveOnNode1 = `${BACKUPS}/${backup.path}`;
    const archiveSum = inNode1(`sha256sum ${archiveOnNode1} | cut -d' ' -f1`);

    // A piece of the folder is lost on its way to the panel; the move goes on.
    panel.cutOnce(piece("PUT"), "after");
    await moves.requestMove(serverId, "local", OWNER);
    const move = await moveEnded();
    expect(move).toMatchObject({ state: "moved" });
    expect(panel.cutsLeft).toBe(0);

    expect((await stored()).host ?? null).toBeNull();
    const here = path.join(process.env.AETHERA_DATA_DIR!, "proj-mover");
    expect(await treeHere(here)).toBe(before);
    const record = (await BackupModel.findById(backup._id).lean())!;
    expect(record.host ?? null).toBeNull();
    expect(await sha256Here(record.path)).toBe(archiveSum);

    // node1 keeps its copy, set aside, and the archive.
    expect(inNode1(`test -d ${DATA}/proj-mover && echo there || echo gone`)).toBe("gone");
    expect(treeOnNode1(`${DATA}/.aethera-left-${move._id}`)).toBe(before);
    expect(inNode1(`sha256sum ${archiveOnNode1} | cut -d' ' -f1`)).toBe(archiveSum);

    await moves.confirmMove(serverId, OWNER);
    expect((await moveEnded()).state).toBe("confirmed");
    expect(inNode1(`ls -a ${DATA}`)).not.toContain(".aethera-left-");
    expect(inNode1(`test -e ${archiveOnNode1} && echo there || echo gone`)).toBe("gone");
  }, 20 * 60_000);

  it("moves it back to node1, owned by the game's user there, and it starts there", async () => {
    const here = path.join(process.env.AETHERA_DATA_DIR!, "proj-mover");
    const before = await treeHere(here);
    const backup = (await BackupModel.findOne({ serverId }).lean())!;
    const archiveSum = await sha256Here(backup.path);

    // A piece is lost on its way from the panel to node1.
    panel.cutOnce(piece("GET"), "before");
    await moves.requestMove(serverId, nodeId, OWNER);
    const move = await moveEnded();
    expect(move.state).toBe("moved");
    expect(panel.cutsLeft).toBe(0);

    expect((await stored()).host).toBe(nodeId);
    expect(treeOnNode1(`${DATA}/proj-mover`)).toBe(before);
    expect(inNode1(`find ${DATA}/proj-mover \\( ! -user 1000 -o ! -group 1000 \\) | wc -l`)).toBe("0");
    expect(inNode1(`ls -a ${DATA}`)).not.toContain(".aethera-move-");
    const record = (await BackupModel.findById(backup._id).lean())!;
    expect(record.host).toBe(nodeId);
    expect(inNode1(`sha256sum ${BACKUPS}/${record.path} | cut -d' ' -f1`)).toBe(archiveSum);

    // This machine keeps its copy until confirmed.
    expect(await exists(path.join(process.env.AETHERA_DATA_DIR!, `.aethera-left-${move._id}`))).toBe(true);
    expect(await exists(backup.path)).toBe(true);

    await servers.startServer(serverId, OWNER);
    expect((await stored()).status).toBe("running");
    await until("Done", async () => JSON.stringify(await servers.fetchLogs(serverId, 20)).includes("Done ("), 60_000);
    await servers.stopServer(serverId, OWNER);

    await moves.confirmMove(serverId, OWNER);
    expect((await moveEnded()).state).toBe("confirmed");
    expect(await exists(path.join(process.env.AETHERA_DATA_DIR!, `.aethera-left-${move._id}`))).toBe(false);
    expect(await exists(backup.path)).toBe(false);
  }, 20 * 60_000);
  it("moves a routed server to this machine, which never routes, as an own port, and back to its name", async () => {
    // The stand-in that answers with its name, on node1 (and here, for its own port).
    exec(NODE1.name, "rm -rf /harness/stand-in");
    const copied = docker(["cp", STAND_IN_DIR, `${NODE1.name}:/harness/stand-in`]);
    if (copied.status !== 0) throw new Error(`copy the stand-in: ${copied.out}`);
    const builtThere = exec(NODE1.name, "docker build -q -t nodes-test-mc:routed /harness/stand-in >/dev/null && echo built", {
      timeoutMs: 300_000,
    });
    expect(builtThere.out).toContain("built");
    expect(docker(["build", "-q", "-t", "nodes-test-mc:routed", STAND_IN_DIR], { timeoutMs: 300_000 }).status).toBe(0);
    // This machine never routes: no domain here, and no router container at any point.
    const noRouterHere = () => expect(docker(["ps", "-aq", "--filter", "name=aethera-router"]).out.trim()).toBe("");
    noRouterHere();

    // node1 routes under node1.test.
    const routing = await import("@/lib/routing/routing.service");
    const sync = await import("@/lib/routing/routes-sync");
    await routing.setPlayersDomain(nodeId, NODE1_DOMAIN, OWNER);

    const name = "routed-mover";
    const made = await servers.createServer(
      PROJECT,
      {
        name: "Routed mover",
        identifier: "routed-mover",
        runtime: "minecraft",
        image: "nodes-test-mc",
        tag: "routed",
        port: 25565,
        memory: 512,
        env: { SERVER_PORT: "25565", STAND_IN_NAME: name },
        host: nodeId,
        route: { name },
      } as Parameters<typeof servers.createServer>[1],
      OWNER,
    );
    serverId = made._id.toString();
    const routedOnNode1 = () => sync.lastRoutingState(nodeId)?.state.routes.some((r) => r.name === name) ?? false;
    const answers = async () => {
      const out = (
        await execAsync(
          NODE1.name,
          `docker run --rm --network host --entrypoint node nodes-test-mc:routed /client.mjs 127.0.0.1 25565 ${name}.${NODE1_DOMAIN}`,
          { timeoutMs: 60_000 },
        )
      ).out.trim();
      return out.startsWith("{") ? (JSON.parse(out) as { name: string }).name : null;
    };

    // It starts on node1 and answers as <name>.node1.test.
    await servers.startServer(serverId, OWNER);
    await until("it answers on node1 by name", async () => (await answers()) === name, 120_000);
    expect(routedOnNode1()).toBe(true);
    await servers.stopServer(serverId, OWNER);

    // This machine has no domain: the move needs a port, and the preview says so.
    const preview = await moves.movePreview(serverId, "local", OWNER, {});
    expect(preview.target.routing).toBe("off");
    await expect(moves.requestMove(serverId, "local", OWNER)).rejects.toMatchObject({ code: "PORT_NEEDED" });
    await moves.requestMove(serverId, "local", OWNER, { port: LOCAL_PORT });
    expect((await moveEnded()).state).toBe("moved");
    expect((await stored()).route ?? null).toBeNull();
    expect((await stored()).port).toBe(LOCAL_PORT);
    expect(routedOnNode1()).toBe(false);

    // Here it answers on its own port.
    await servers.startServer(serverId, OWNER);
    await until("the server runs here", async () => (await stored()).status === "running", 120_000);
    const published = docker(["ps", "--filter", "label=aethera.type", "--format", "{{.Names}} {{.Ports}}"]).out;
    expect(published).toContain(`:${LOCAL_PORT}->`);
    await servers.stopServer(serverId, OWNER);
    noRouterHere();

    // Back: its name on node1 again.
    await moves.revertMove(serverId, OWNER, { understood: true });
    expect((await moveEnded()).state).toBe("reverted");
    expect((await stored()).route).toMatchObject({ name });
    await servers.startServer(serverId, OWNER);
    await until("it answers on node1 by name again", async () => (await answers()) === name, 120_000);
    expect(routedOnNode1()).toBe(true);
    await servers.stopServer(serverId, OWNER);
    noRouterHere();
  }, 30 * 60_000);
});
