import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CA_FILE, NODE1, PANEL_PORT, exec, execAsync, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// Moving the panel, as a node lives it: the stand-in VM nodes-test-node1 with
// the runner built from this checkout and a server running on it, and the
// panel's real handlers over https in this process. The panel "on the new
// machine" is the same handlers on another port with a copy of the database,
// its generation raised and a restore record, as aethera-migrate.sh restore
// leaves them (the script itself is panel-move-scripts.docker.test.ts). Opt in:
//
//   NODES_TEST_NODE1=1 npx vitest run src/__tests__/nodes/panel-move-node1.docker.test.ts
//
// The sequence: prepare (the node takes the new address) → the old panel
// stops → the new one starts (the node moves over by itself) → the new one
// stops and the old one is started by hand (the node refuses it) → resume on
// the old one (the node comes back). The server on the node runs throughout.

const ENABLED = process.env.NODES_TEST_NODE1 === "1";

const STAND_IN = String.raw`#!/bin/sh
echo "Starting stand-in server"
trap 'echo "Stopping stand-in server"; exit 0' TERM INT
( while true; do echo stand-in | nc -l -p 25565 >/dev/null 2>&1; done ) &
echo 'Done (0.1s)! For help, type "help"'
while true; do sleep 1 & wait $!; done
`;

const OLD_DB = "panel-old";
const NEW_DB = "panel-new";
const NEW_PORT = PANEL_PORT + 1;
const ADMIN = new mongoose.Types.ObjectId().toString();
const PROJECT = "proj";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel | null = null;
let routes: Awaited<ReturnType<typeof runnerRoutes>>;
let oldUrl = "";
let newUrl = "";
let nodeId = "";
let serverId = "";
let containerId = "";
let startedAt = "";
let oldGeneration = 0;
/** The restored panel's generation, as aethera-migrate.sh restore raised it. */
let newGeneration = 0;

let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let sessions: typeof import("@/lib/nodes/sessions");
let outbox: typeof import("@/lib/nodes/outbox");
let presence: typeof import("@/lib/nodes/presence");
let limits: typeof import("@/lib/nodes/limits");
let identity: typeof import("@/lib/nodes/identity");
let streams: typeof import("@/lib/nodes/streams");
let alone: typeof import("@/lib/nodes/alone");
let maintenance: typeof import("@/lib/services/maintenance");
let move: typeof import("@/lib/services/panel-move.service");
let servers: typeof import("@/lib/services/server.service");
let connection: typeof import("@/lib/db/connection");
let PanelIdentityModel: typeof import("@/lib/db/models/panel-identity").PanelIdentityModel;
let PanelMoveModel: typeof import("@/lib/db/models/panel-move").PanelMoveModel;

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const online = () => presence.isOnline(nodeId) && !presence.isFresh(nodeId);
const inNode1 = (script: string) => exec(NODE1.name, script).out.trim();
const runnerLog = () => inNode1("docker logs aethera-runner 2>&1 | tail -n 400");
const serverState = () => inNode1(`docker inspect -f '{{.State.Running}} {{.State.StartedAt}}' ${containerId}`);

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
  maintenance.forgetMaintenance();
}

async function switchDatabase(name: string): Promise<void> {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  process.env.MONGODB_URI = mongo.getUri(name);
  await connection.connectDB();
}

/** A panel process: its database, its address, its port. */
async function startPanel(db: string, url: string, port: number): Promise<void> {
  forgetPanelMemory();
  await switchDatabase(db);
  process.env.APP_PUBLIC_URL = url;
  await maintenance.loadMaintenance();
  panel = new TestPanel({ host: harness.listenHost, port, cert: harness.cert, key: harness.key, routes });
  await panel.start();
}

async function stopPanel(): Promise<void> {
  await panel?.stop();
  panel = null;
}

async function generation(): Promise<number> {
  return (await PanelIdentityModel.findOne().lean<{ generation: number }>())!.generation;
}

/** What the export counts (aethera-migrate.sh SURVEY_JS), in the database in use. */
async function countNow(): Promise<Record<string, unknown>> {
  const db = mongoose.connection.db!;
  const now = new Date();
  const expiries = (await db.collection("userfiles").find({ expiresAt: { $gt: now } }).toArray()).map((f) =>
    (f.expiresAt as Date).getTime(),
  );
  return {
    users: await db.collection("users").countDocuments(),
    roles: await db.collection("roles").countDocuments(),
    projects: await db.collection("projects").countDocuments(),
    servers: await db.collection("servers").countDocuments(),
    blueprints: await db.collection("blueprints").countDocuments(),
    backups: await db.collection("backups").countDocuments(),
    userFiles: expiries.length,
    nodes: await db.collection("nodes").countDocuments({ state: "active" }),
    modules: await db.collection("installedmodules").countDocuments(),
    userFileExpiries: expiries,
  };
}

async function copyDatabase(from: string, to: string): Promise<void> {
  const client = await mongoose.mongo.MongoClient.connect(mongo.getUri());
  try {
    const source = client.db(from);
    const target = client.db(to);
    await target.dropDatabase();
    for (const { name } of await source.listCollections().toArray()) {
      const docs = await source.collection(name).find().toArray();
      if (docs.length) await target.collection(name).insertMany(docs);
    }
  } finally {
    await client.close();
  }
}

describe.skipIf(!ENABLED)("moving the panel: a node on the stand-in VM follows, refuses the old panel, and comes back", () => {
  beforeAll(async () => {
    harness = up();
    oldUrl = harness.panelUrl;
    newUrl = harness.panelUrl.replace(`:${PANEL_PORT}`, `:${NEW_PORT}`);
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
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    process.env.AETHERA_ALLOWED_IMAGES = "nodes-test-mc";
    connection = await import("@/lib/db/connection");
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    sessions = await import("@/lib/nodes/sessions");
    outbox = await import("@/lib/nodes/outbox");
    presence = await import("@/lib/nodes/presence");
    limits = await import("@/lib/nodes/limits");
    identity = await import("@/lib/nodes/identity");
    streams = await import("@/lib/nodes/streams");
    alone = await import("@/lib/nodes/alone");
    maintenance = await import("@/lib/services/maintenance");
    move = await import("@/lib/services/panel-move.service");
    servers = await import("@/lib/services/server.service");
    PanelIdentityModel = (await import("@/lib/db/models/panel-identity")).PanelIdentityModel;
    PanelMoveModel = (await import("@/lib/db/models/panel-move")).PanelMoveModel;
    routes = await runnerRoutes();

    await startPanel(OLD_DB, oldUrl, PANEL_PORT);
    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.create({ name: "Proj", key: PROJECT, owner: ADMIN, members: [] });
    await (await import("@/lib/docker/event-listener")).listenToNodes();

    const added = await nodes.addNode("node1", await nodeMaker(ADMIN));
    nodeId = added.nodeId;
    const command = `${setup.installCommand(oldUrl, added.token)} --ca-cert ${CA_FILE} --allowed-images nodes-test-mc`;
    const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
    if (run.status !== 0) throw new Error(`install: ${run.out}`);
    await until("node1 online", online, 90_000);
    await nodes.updateNode(nodeId, { address: NODE1.ip }, ADMIN);
    oldGeneration = await generation();
  }, 40 * 60_000);

  afterAll(async () => {
    delete process.env.AETHERA_ALLOWED_IMAGES;
    await stopPanel();
    if (presence) forgetPanelMemory();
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
  }, 180_000);

  it("runs a server on the node, from the old panel", async () => {
    const server = await servers.createServer(
      PROJECT,
      { name: "Survival", identifier: "survival", runtime: "minecraft", image: "nodes-test-mc", tag: "stable", port: 25565, memory: 512, host: nodeId },
      ADMIN,
    );
    serverId = server._id.toString();
    await servers.startServer(serverId, ADMIN);
    const { ServerModel } = await import("@/lib/db/models/server");
    containerId = (await ServerModel.findById(serverId).lean<{ containerId: string }>())!.containerId;
    const state = serverState();
    expect(state.startsWith("true ")).toBe(true);
    startedAt = state.slice(5);
  }, 180_000);

  it("prepares the move: maintenance on, the node stays connected and takes the new address", async () => {
    const view = await move.prepareMove(ADMIN, { address: { mode: "new", url: newUrl }, servers: "nodes", leftovers: [] });
    expect(view.maintenance?.reason).toBe("move");
    const doc = await PanelMoveModel.findOne({ key: "panel" }).lean<{ prepared: { announcedTo: string[] } }>();
    expect(doc!.prepared.announcedTo).toEqual([nodeId]);
    const state = JSON.parse(inNode1("docker exec aethera-runner cat /var/lib/aethera-runner/state.json")) as {
      panelUrl: string;
      otherUrls?: string[];
    };
    expect(state.panelUrl).toBe(oldUrl);
    expect(state.otherUrls).toContain(newUrl);
    await new Promise((r) => setTimeout(r, 5_000));
    expect(online()).toBe(true);
  }, 120_000);

  it("moves: the old panel stops, the new one starts with a higher generation, the node follows, the server ran throughout", async () => {
    const counts = await countNow();
    await stopPanel();
    await copyDatabase(OLD_DB, NEW_DB);

    // What aethera-migrate.sh restore leaves in the new database.
    // RESTORE_JS: the generation at least the time in seconds, the old move
    // forgotten; the prepared new address goes into .env as APP_PUBLIC_URL.
    const client = await mongoose.mongo.MongoClient.connect(mongo.getUri());
    let restoredUrl = "";
    try {
      const db = client.db(NEW_DB);
      newGeneration = Math.max(oldGeneration + 1, Math.floor(Date.now() / 1000));
      await db.collection("panelidentities").updateOne({}, { $set: { generation: newGeneration } });
      const before = await db.collection("panelmoves").findOne({ key: "panel" });
      restoredUrl = before?.prepared?.address?.mode === "new" ? String(before.prepared.address.url) : "";
      const at = new Date();
      await db.collection("panelmoves").updateOne(
        { key: "panel" },
        {
          $set: {
            restore: {
              at, bundleId: "0".repeat(32), bundleCreatedAt: at, panelVersion: "0.0.0",
              fromGeneration: oldGeneration, generation: newGeneration,
              includeLocalServers: false, localHostOff: false, counts, pieces: [], images: [],
              repairs: null, endedAt: null, endedBy: null,
            },
            maintenance: { since: at, reason: "restored", by: null },
            prepared: null,
            exported: null,
          },
        },
      );
    } finally {
      await client.close();
    }
    expect(restoredUrl).toBe(newUrl);
    await startPanel(NEW_DB, restoredUrl, NEW_PORT);
    expect(await generation()).toBe(newGeneration);
    expect(newGeneration).toBeGreaterThanOrEqual(1_700_000_000);

    await until("node1 online at the new panel", online, 4 * 60_000);
    expect(runnerLog()).toContain(`Switched to ${newUrl}`);
    expect(serverState()).toBe(`true ${startedAt}`);

    const view = await move.getPanelMoveView();
    expect(view.maintenance?.reason).toBe("restored");
    expect(view.report?.runners.every((r) => r.online)).toBe(true);
    expect(view.report?.differences).toEqual([]);
  }, 8 * 60_000);

  it("refuses the old panel, started again by hand, once the new one is gone", async () => {
    await stopPanel();
    await startPanel(OLD_DB, oldUrl, PANEL_PORT);
    expect(await generation()).toBe(oldGeneration);
    await until("the runner refusing the old panel", () => runnerLog().includes(`Did not switch to ${oldUrl}`), 4 * 60_000);
    await new Promise((r) => setTimeout(r, 10_000));
    expect(online()).toBe(false);
    expect(serverState()).toBe(`true ${startedAt}`);
  }, 8 * 60_000);

  it("comes back to the old panel after resume, which raised its generation above the new one's", async () => {
    await stopPanel();
    // What aethera-migrate.sh resume does in the old database.
    const client = await mongoose.mongo.MongoClient.connect(mongo.getUri());
    try {
      const db = client.db(OLD_DB);
      // RESUME_JS with --above: above its own and the new panel's.
      const resumed = Math.max(oldGeneration + 2, newGeneration + 1, Math.floor(Date.now() / 1000));
      await db.collection("panelidentities").updateOne({}, { $set: { generation: resumed } });
      await db.collection("panelmoves").updateOne(
        { key: "panel" },
        { $set: { maintenance: { since: new Date(), reason: "resumed", by: null } } },
      );
    } finally {
      await client.close();
    }
    await startPanel(OLD_DB, oldUrl, PANEL_PORT);
    await until("node1 online at the old panel again", online, 6 * 60_000);
    expect(runnerLog()).toContain(`Switched to ${oldUrl}`);
    expect(serverState()).toBe(`true ${startedAt}`);

    const ended = await move.endMaintenance(ADMIN);
    expect(ended.maintenance).toBeNull();
  }, 10 * 60_000);
});
