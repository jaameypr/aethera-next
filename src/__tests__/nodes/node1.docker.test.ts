import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { readFileSync } from "node:fs";
import { CA_FILE, NODE1, PANEL_PORT, exec, execAsync, reachableListeners, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// A node, for real: the stand-in VM nodes-test-node1 (Docker in Docker), the
// runner image built from this checkout and pulled by digest, the install
// command the panel shows, and the panel's real handlers over https in this
// process. Opt in, it needs Docker and takes minutes the first time:
//
//   NODES_TEST_NODE1=1 npx vitest run src/__tests__/nodes/node1.docker.test.ts
//
// The harness stays up for the next run (stages 3 to 7 build on it);
// `npx tsx src/__tests__/nodes/harness/cli.ts down` removes it.

const ENABLED = process.env.NODES_TEST_NODE1 === "1";
const VERSION = (JSON.parse(readFileSync("package.json", "utf-8")) as { version: string }).version;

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
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

const admin = new mongoose.Types.ObjectId().toString();
let nodeId = "";
let token = "";

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const online = async () => (await nodes.nodeState(nodeId))?.online === true;

describe.skipIf(!ENABLED)("a node: one command on a stand-in VM, against the panel over https", () => {
  beforeAll(async () => {
    harness = up();

    await mongoose.disconnect();
    global.mongooseConnection = { conn: null, promise: null };
    mongo = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongo.getUri();
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
    process.env.APP_PUBLIC_URL = harness.panelUrl;
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    await (await import("@/lib/db/connection")).connectDB();
    nodes = await import("@/lib/nodes/node.service");
    setup = await import("@/lib/nodes/setup");
    sessions = await import("@/lib/nodes/sessions");
    outbox = await import("@/lib/nodes/outbox");
    presence = await import("@/lib/nodes/presence");
    limits = await import("@/lib/nodes/limits");
    identity = await import("@/lib/nodes/identity");
    NodeModel = (await import("@/lib/db/models/node")).NodeModel;
    ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;

    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: await runnerRoutes(),
    });
    await panel.start();
  }, 30 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    if (harness) resetNode1();
    await mongoose.disconnect();
    await mongo?.stop();
  }, 120_000);

  let before: string[] = [];

  it("one command on a fresh machine makes an online node, and asks nothing", async () => {
    before = reachableListeners(NODE1.name);
    const added = await nodes.addNode("node1", await nodeMaker(admin));
    nodeId = added.nodeId;
    token = added.token;
    expect(setup.nodeSetup().ready).toBe(true);

    // The command the panel shows; --ca-cert only because this panel's
    // certificate comes from the harness's own CA, not a public one.
    const command = `${setup.installCommand(harness.panelUrl, token)} --ca-cert ${CA_FILE}`;
    const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
    expect(run.status, run.out).toBe(0);
    expect(run.out).not.toMatch(/\[y\/N\]/);
    expect(run.out).toMatch(/The runner runs/);

    await until("node1 online", online, 60_000);
    const node = await NodeModel.findById(nodeId).lean();
    expect(node?.state).toBe("active");
    expect(node?.runnerVersion).toBe(VERSION);
    // The machine's own name, and the key the install printed at its end.
    expect(node?.hostname).toBe(exec(NODE1.name, "uname -n").out.trim());
    expect(run.out.trim().split("\n").at(-1)).toContain(`fingerprint ${node?.keyFingerprint}.`);
    // The panel asked for its capacity as it came online: the data folder's disk too.
    await until(
      "capacity reported",
      async () => {
        const n = await NodeModel.findById(nodeId).lean();
        const capacity = n?.capacity as { memory?: { total?: number }; disk?: { data?: unknown } } | null;
        return (capacity?.memory?.total ?? 0) > 0 && !!capacity?.disk?.data;
      },
      30_000,
    );
  }, 360_000);

  it("runs the runner as the design says: pinned image, socket and both folders, no port, restarts", () => {
    const inspect = JSON.parse(exec(NODE1.name, "docker inspect aethera-runner").out)[0];
    expect(inspect.Config.Image).toBe(harness.runnerImage);
    expect(inspect.HostConfig.RestartPolicy.Name).toBe("unless-stopped");
    expect(inspect.HostConfig.Privileged).toBe(false);
    expect(inspect.HostConfig.PublishAllPorts).toBe(false);
    expect(Object.keys(inspect.HostConfig.PortBindings ?? {})).toEqual([]);
    expect(inspect.HostConfig.NetworkMode).toBe("bridge");
    const mounts = (inspect.Mounts as { Type: string; Source?: string; Name?: string; Destination: string }[])
      .map((m) => `${m.Type === "volume" ? m.Name : m.Source} -> ${m.Destination}`)
      .sort();
    expect(mounts).toEqual(
      [
        "/home/.aethera/backup -> /home/.aethera/backup",
        "/home/.aethera/run -> /home/.aethera/run",
        `${CA_FILE} -> /etc/aethera/panel-ca.pem`,
        "/var/run/docker.sock -> /var/run/docker.sock",
        "aethera-runner -> /var/lib/aethera-runner",
      ].sort(),
    );
    // The install token was for enrollment only: it stays nowhere on the node.
    expect(JSON.stringify(inspect)).not.toContain(token);
  });

  it("opens no port on the node: nothing more listens than before (a VM: its SSH)", () => {
    expect(reachableListeners(NODE1.name)).toEqual(before);
    expect(before).toEqual([]);
  });

  it("refuses the used install token, and logs it", async () => {
    const run = await execAsync(
      NODE1.name,
      [
        `docker run --rm -v nodes-test-reuse:/var/lib/aethera-runner -v ${CA_FILE}:${CA_FILE}:ro -e NODE_EXTRA_CA_CERTS=${CA_FILE}`,
        `-e AETHERA_INSTALL_TOKEN=${token} ${harness.runnerImage} enroll --panel ${harness.panelUrl}`,
        "; status=$?; docker volume rm nodes-test-reuse >/dev/null 2>&1; exit $status",
      ].join(" "),
      { timeoutMs: 120_000 },
    );
    expect(run.status).not.toBe(0);
    const refused = await ProjectLogModel.findOne({ action: "NODE_ENROLL_REFUSED" }).lean();
    expect(refused?.details).toMatchObject({ nodeName: "node1", reason: "used" });
  }, 150_000);

  it("comes back on its own after a panel restart", async () => {
    await panel.stop();
    // What a new panel process does not have: sessions, orders, presence, its cached key.
    sessions.resetSessions();
    outbox.dropAll();
    presence.forgetAll();
    limits.resetRateLimits();
    identity.forgetPanelIdentity();
    await new Promise((r) => setTimeout(r, 3_000));
    await panel.start();
    await until("node1 back online", async () => presence.lastSeen(nodeId) !== null, 90_000);
    expect(await online()).toBe(true);
  }, 120_000);

  it("cuts off a revoked node, which cannot come back, not even by restarting its runner", async () => {
    await nodes.revokeNode(nodeId, admin);
    expect(await online()).toBe(false);
    await execAsync(NODE1.name, "docker restart aethera-runner >/dev/null", { timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 15_000));
    expect(presence.lastSeen(nodeId)).toBeNull();
    expect((await nodes.nodeState(nodeId))?.state).toBe("revoked");
    const logs = exec(NODE1.name, "docker logs aethera-runner 2>&1").out;
    expect(logs).toMatch(/refuses this node/);
  }, 120_000);
});
