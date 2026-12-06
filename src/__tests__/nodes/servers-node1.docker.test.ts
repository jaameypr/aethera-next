import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { CA_FILE, NODE1, PANEL_PORT, REGISTRY, exec, execAsync, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import type { LogLine } from "@/host/types";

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

    const added = await nodes.addNode("node1", OWNER);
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
