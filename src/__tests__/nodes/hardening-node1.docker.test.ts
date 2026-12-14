import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { CA_FILE, NODE1, PANEL_PORT, REGISTRY, buildRunnerImage, exec, execAsync, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";

// Server hardening on a node, with the real image itzg/minecraft-server, end
// to end through the panel: the stand-in VM nodes-test-node1 with the runner
// built from this checkout (built again here: the runner answers
// node.hardening and takes --server-hardening on update). It downloads the
// image, Minecraft and a plugin, and starts one server at a time at 512 MB:
//
//   NODES_TEST_NODE1=1 NODES_TEST_ITZG=1 npx vitest run src/__tests__/nodes/hardening-node1.docker.test.ts
//
// A node installed without hardening (as one from before it was the default)
// runs a server and keeps its container; its files are then made root's.
// Hardening turned on with the install command's --update is refused while a
// server's container has ENABLE_AUTOPAUSE, then done. The old server starts
// hardened in a new container and keeps its world; a new Paper server with a
// plugin starts, makes its world and stops, hardened; and a server with
// ENABLE_AUTOPAUSE is refused by the panel and by the node itself.

const ENABLED = process.env.NODES_TEST_NODE1 === "1" && process.env.NODES_TEST_ITZG === "1";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let presence: typeof import("@/lib/nodes/presence");
let outbox: typeof import("@/lib/nodes/outbox");
let hosts: typeof import("@/lib/hosts");
let servers: typeof import("@/lib/services/server.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;

const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECT = "proj";
let nodeId = "";

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

const online = () => presence.isOnline(nodeId) && !presence.isFresh(nodeId);
const inNode1 = (script: string) => exec(NODE1.name, script).out.trim();
const record = async (id: string) => (await ServerModel.findById(id).lean())!;

/** What Docker on node1 says of a container: its rights, its labels. */
function rightsOf(containerId: string) {
  const info = JSON.parse(inNode1(`docker inspect ${containerId}`))[0] as {
    HostConfig: { CapDrop: string[] | null; CapAdd: string[] | null; SecurityOpt: string[] | null };
    Config: { Labels: Record<string, string> };
  };
  return {
    // Docker may give them back as CAP_…
    capDrop: (info.HostConfig.CapDrop ?? []).map((c) => c.replace(/^CAP_/, "")),
    capAdd: (info.HostConfig.CapAdd ?? []).map((c) => c.replace(/^CAP_/, "")),
    securityOpt: info.HostConfig.SecurityOpt ?? [],
    hardenedLabel: info.Config.Labels["aethera.hardened"],
  };
}

/** A Minecraft client's status request to node1's port, from another machine on the network. */
const pingMinecraft = (port: number) =>
  exec(
    REGISTRY.name,
    String.raw`printf '\007\000\000\001x\143\335\001\001\000' | nc -w 5 ${NODE1.ip} ${port} 2>/dev/null`,
  ).out;

async function waitDone(id: string, after = 0): Promise<string> {
  let log = "";
  await until(
    "Minecraft is up",
    async () => {
      const lines = await servers.fetchLogs(id, 400);
      log = lines.map((l) => l.message).join("\n");
      return lines.filter((l) => l.message.includes("Done (")).length > after;
    },
    12 * 60_000,
  );
  return log;
}

/** The panel's install script with these flags, as root on node1. */
function script(flags: string): string {
  return `${setup.scriptCommand(harness.panelUrl, flags)}`;
}

async function mcServer(identifier: string, port: number, extra: Record<string, unknown> = {}) {
  const made = await servers.createServer(
    PROJECT,
    {
      name: identifier,
      identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "java21",
      port,
      memory: 512,
      version: "1.21.4",
      host: nodeId,
      ...extra,
    },
    OWNER,
  );
  return made._id.toString();
}

/** Free page cache of the machine Docker runs in: a Minecraft start needs the memory. */
function freeCache() {
  exec(NODE1.name, "sync; echo 1 > /proc/sys/vm/drop_caches");
}

const log: string[] = [];
const note = (line: string) => {
  log.push(line);
  console.log(`[hardening-node1] ${line}`);
};

describe.skipIf(!ENABLED)("server hardening on a node, with the real Minecraft image", () => {
  beforeAll(async () => {
    harness = up();
    // This checkout's runner, whatever another run left in the harness.
    harness = { ...harness, runnerImage: buildRunnerImage() };
    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    // The panel's own machine does not harden here: what counts is the node's.
    delete process.env.AETHERA_SERVER_HARDENING;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    presence = await import("@/lib/nodes/presence");
    outbox = await import("@/lib/nodes/outbox");
    hosts = await import("@/lib/hosts");
    servers = await import("@/lib/services/server.service");
    ServerModel = (await import("@/lib/db/models/server")).ServerModel;
    NodeModel = (await import("@/lib/db/models/node")).NodeModel;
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
  }, 40 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    if (harness) {
      exec(NODE1.name, "docker ps -aq --filter label=aethera.type | xargs -r docker rm -f >/dev/null 2>&1; true");
      // The image this test pulled: node1 is a fresh VM again.
      exec(NODE1.name, "docker images -q itzg/minecraft-server | xargs -r docker rmi -f >/dev/null 2>&1; true");
      resetNode1();
    }
    await mongoose.disconnect();
    await mongo?.stop();
  }, 300_000);

  let oldId = "";
  let regionsBefore = "";

  it("a node installed with --no-server-hardening (as before) runs a server unhardened", async () => {
    const added = await nodes.addNode("node1", OWNER);
    nodeId = added.nodeId;
    const run = await execAsync(
      NODE1.name,
      `${setup.installCommand(harness.panelUrl, added.token)} --ca-cert ${CA_FILE} --no-server-hardening`,
      { timeoutMs: 300_000 },
    );
    expect(run.status, run.out).toBe(0);
    expect(inNode1("docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' aethera-runner")).toContain(
      "AETHERA_SERVER_HARDENING=false",
    );
    await until("node1 online", online, 90_000);
    await nodes.updateNode(nodeId, { address: NODE1.ip }, OWNER);
    await until("the node says it does not harden", async () => (await NodeModel.findById(nodeId).lean())?.serverHardening === false, 90_000);

    freeCache();
    oldId = await mcServer("old", 25570);
    await servers.startServer(oldId, OWNER);
    const started = await waitDone(oldId);
    note(`unhardened start: ${started.split("\n").find((l) => l.includes("Done (")) ?? ""}`);
    const container = (await record(oldId)).containerId!;
    expect(rightsOf(container)).toMatchObject({ capDrop: [], securityOpt: [] });
    expect(rightsOf(container).hardenedLabel).toBeUndefined();
    // A normal stop keeps the container, as a server stopped before the update had it.
    await servers.softStopServer(oldId, OWNER);
    expect((await record(oldId)).containerId).toBe(container);
    // The world it made, saved by the stop.
    regionsBefore = inNode1("ls /home/.aethera/run/proj-old/world/region");
    expect(regionsBefore).toMatch(/\.mca/);
    inNode1("echo before > /home/.aethera/run/proj-old/world/aethera-marker");
    // Files of a server from before 1.3.0 may be root's.
    inNode1("chown -R 0:0 /home/.aethera/run/proj-old");
    expect(inNode1("stat -c %u /home/.aethera/run/proj-old/world/level.dat")).toBe("0");
    note(`old server: kept container ${container.slice(0, 12)}, world owned by root`);
  }, 20 * 60_000);

  it("turning hardening on with --update is refused while a server's container has ENABLE_AUTOPAUSE", async () => {
    const pausedId = await mcServer("paused", 25571, { env: { ENABLE_AUTOPAUSE: "TRUE" } });
    // Taken while the node does not harden: autopause works there. Started and stopped at once.
    await servers.startServer(pausedId, OWNER);
    await servers.softStopServer(pausedId, OWNER);
    const pausedContainer = (await record(pausedId)).containerId!;
    expect(inNode1(`docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${pausedContainer}`)).toContain(
      "ENABLE_AUTOPAUSE=TRUE",
    );

    const refused = await execAsync(NODE1.name, script("--update --server-hardening"), { timeoutMs: 300_000 });
    note(`--update --server-hardening with autopause: exit ${refused.status}: ${refused.out.trim().split("\n").pop()}`);
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("aethera-mc-proj-paused");
    expect(refused.out).toMatch(/Remove ENABLE_AUTOPAUSE/);
    expect(inNode1("docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' aethera-runner")).toContain(
      "AETHERA_SERVER_HARDENING=false",
    );

    await servers.deleteServer(pausedId, OWNER);
    const done = await execAsync(NODE1.name, script("--update --server-hardening"), { timeoutMs: 600_000 });
    note(`--update --server-hardening: exit ${done.status}: ${done.out.trim().split("\n").slice(-2).join(" | ")}`);
    expect(done.status, done.out).toBe(0);
    expect(inNode1("docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' aethera-runner")).toContain(
      "AETHERA_SERVER_HARDENING=true",
    );
    await until("node1 online again", online, 180_000);
    await until("the node says it hardens", async () => (await NodeModel.findById(nodeId).lean())?.serverHardening === true, 180_000);
  }, 20 * 60_000);

  it("starts the server from before hardened, in a new container, with its world (files root's, then the server user's)", async () => {
    freeCache();
    const kept = (await record(oldId)).containerId;
    await servers.startServer(oldId, OWNER);
    const started = await waitDone(oldId);
    const container = (await record(oldId)).containerId!;
    note(`hardened start of the old server: ${started.split("\n").find((l) => l.includes("Done (")) ?? ""}`);
    expect(container).not.toBe(kept);
    expect(rightsOf(container)).toEqual({
      capDrop: ["ALL"],
      capAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL"],
      securityOpt: ["no-new-privileges"],
      hardenedLabel: "true",
    });
    expect(pingMinecraft(25570)).toContain('"name":"1.21.4"');
    // Its world is the one it had; its files are the server user's now.
    expect(inNode1("cat /home/.aethera/run/proj-old/world/aethera-marker")).toBe("before");
    for (const region of regionsBefore.split("\n")) {
      expect(inNode1("ls /home/.aethera/run/proj-old/world/region")).toContain(region);
    }
    expect(inNode1("stat -c %u /home/.aethera/run/proj-old/world/level.dat")).toBe("1000");
    note(`old server files now owned by ${inNode1("stat -c %u:%g /home/.aethera/run/proj-old/world")}`);

    // A restart from files the server user owns: the same container, hardened, up again.
    await servers.softStopServer(oldId, OWNER);
    await servers.startServer(oldId, OWNER);
    await waitDone(oldId);
    expect((await record(oldId)).containerId).toBe(container);
    await servers.stopServer(oldId, OWNER);
    expect((await record(oldId)).status).toBe("stopped");
    expect(inNode1("ls /home/.aethera/run/proj-old/world")).toContain("level.dat");
    await servers.deleteServer(oldId, OWNER);
  }, 30 * 60_000);

  it("runs a new Paper server with a plugin hardened: start, world, stop", async () => {
    freeCache();
    const id = await mcServer("paper", 25572, { serverType: "paper", env: { MODRINTH_PROJECTS: "chunky" } });
    await servers.startServer(id, OWNER);
    const started = await waitDone(id);
    const container = (await record(id)).containerId!;
    note(`paper: ${started.split("\n").find((l) => /Chunky/.test(l)) ?? "(no Chunky line)"}`);
    note(`paper: ${started.split("\n").find((l) => l.includes("Done (")) ?? ""}`);
    expect(rightsOf(container)).toMatchObject({ capDrop: ["ALL"], securityOpt: ["no-new-privileges"], hardenedLabel: "true" });
    expect(started).toMatch(/Enabling Chunky/);
    expect(pingMinecraft(25572)).toContain("1.21.4");
    expect(inNode1("ls /home/.aethera/run/proj-paper/plugins")).toMatch(/Chunky.*\.jar/i);
    await servers.stopServer(id, OWNER);
    expect((await record(id)).status).toBe("stopped");
    expect(inNode1(`docker ps -aq --filter name=aethera-mc-proj-paper`)).toBe("");
    // The world it made, saved by the stop.
    expect(inNode1("ls /home/.aethera/run/proj-paper/world")).toContain("level.dat");
    expect(inNode1("ls /home/.aethera/run/proj-paper/world/region")).toMatch(/\.mca/);
    await servers.deleteServer(id, OWNER);
  }, 30 * 60_000);

  it("refuses a server with ENABLE_AUTOPAUSE on the hardened node: the panel, and the node itself", async () => {
    await expect(mcServer("auto", 25573, { env: { ENABLE_AUTOPAUSE: "true" } })).rejects.toMatchObject({
      statusCode: 409,
      code: "AUTOPAUSE_HARDENED",
    });
    // Asked directly, the node's runner refuses it too, before it makes anything.
    const host = hosts.hostFor({ host: nodeId });
    const refusal = await host.containers
      .deploy(
        { id: new mongoose.Types.ObjectId().toString(), projectKey: PROJECT, identifier: "direct" },
        { preset: "minecraft", image: "itzg/minecraft-server", tag: "java21", env: { EULA: "TRUE", ENABLE_AUTOPAUSE: "on" } },
      )
      .then(
        () => null,
        (err: Error) => err.message,
      );
    note(`node's own refusal: ${refusal}`);
    expect(refusal).toMatch(/ENABLE_AUTOPAUSE/);
    expect(inNode1("ls /home/.aethera/run")).not.toContain("proj-direct");
    expect(inNode1("docker ps -aq --filter name=aethera-mc-proj-direct")).toBe("");
  }, 120_000);
});
