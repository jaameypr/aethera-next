import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { readFileSync } from "node:fs";
import { CA_FILE, NODE1, PANEL_PORT, REGISTRY_ADDRESS, exec, execAsync, resetNode1, up, type Harness } from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// A runner updated and a node removed, for real (design 6.13): the stand-in
// VM nodes-test-node1, a second runner image built from this checkout (the
// same version, another digest), the panel's update order and the install
// script's --update, --uninstall and --purge. Opt in, it needs Docker:
//
//   NODES_TEST_NODE1=1 npx vitest run src/__tests__/nodes/update-node1.docker.test.ts

const ENABLED = process.env.NODES_TEST_NODE1 === "1";
const VERSION = (JSON.parse(readFileSync("package.json", "utf-8")) as { version: string }).version;
const NEXT_VERSION = VERSION.replace(/^(\d+)\.(\d+)\.(\d+).*$/, (_all, major, minor, patch) => `${major}.${minor}.${Number(patch) + 1}`);
/** A server's container as the runner leaves it alone: nothing but the label. */
const STANDIN = "standin-server";

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let updates: typeof import("@/lib/nodes/node-update.service");
let setup: typeof import("@/lib/nodes/setup");
let presence: typeof import("@/lib/nodes/presence");
let outbox: typeof import("@/lib/nodes/outbox");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

const admin = new mongoose.Types.ObjectId().toString();
let nodeId = "";
let next = "";

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

function inspect(name: string): { Id: string; Config: { Image: string }; State: { Running: boolean; StartedAt: string } } | null {
  const run = exec(NODE1.name, `docker inspect ${name} 2>/dev/null`);
  return run.status === 0 ? JSON.parse(run.out)[0] : null;
}

/**
 * The same runner as the next patch version, under another digest: a runner
 * takes a newer version only, not another build of its own (review P3).
 */
function buildNextImage(): string {
  const tag = `${REGISTRY_ADDRESS}/aethera-runner:${NEXT_VERSION}`;
  const build = exec(
    NODE1.name,
    `docker build -q --build-arg AETHERA_RUNTIME_VERSION=${NEXT_VERSION} --label nodes-test.build=${Date.now()} -f /harness/src/Dockerfile.runner -t ${tag} /harness/src && docker push -q ${tag}`,
    { timeoutMs: 900_000 },
  );
  if (build.status !== 0) throw new Error(`Building the next runner image failed: ${build.out}`);
  const repoDigest = exec(NODE1.name, `docker inspect -f '{{index .RepoDigests 0}}' ${tag}`).out.trim();
  const digest = repoDigest.split("@")[1];
  if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? "")) throw new Error(`No digest for ${tag}: ${repoDigest}`);
  // Taken off node1 again: the update pulls it as on a real node.
  exec(NODE1.name, `docker rmi ${tag} >/dev/null 2>&1; true`);
  return `${tag}@${digest}`;
}

async function install(name: string): Promise<string> {
  const added = await nodes.addNode(name, await nodeMaker(admin));
  const command = `${setup.installCommand(harness.panelUrl, added.token)} --ca-cert ${CA_FILE}`;
  const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
  expect(run.status, run.out).toBe(0);
  await until(`${name} online`, async () => (await nodes.nodeState(added.nodeId))?.online === true, 90_000);
  return added.nodeId;
}

describe.skipIf(!ENABLED)("a runner updated and a node removed, on a stand-in VM (design 6.13)", () => {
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
    updates = await import("@/lib/nodes/node-update.service");
    setup = await import("@/lib/nodes/setup");
    presence = await import("@/lib/nodes/presence");
    outbox = await import("@/lib/nodes/outbox");
    NodeModel = (await import("@/lib/db/models/node")).NodeModel;
    ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
    updates.watchRunnerUpdates();

    panel = new TestPanel({
      host: harness.listenHost,
      port: PANEL_PORT,
      cert: harness.cert,
      key: harness.key,
      routes: await runnerRoutes(),
    });
    await panel.start();
    next = buildNextImage();
  }, 30 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    presence?.forgetAll();
    outbox?.dropAll();
    if (harness) {
      exec(NODE1.name, `docker rm -f ${STANDIN} aethera-runner-old aethera-runner-update aethera-runner-update-version >/dev/null 2>&1; true`);
      resetNode1();
    }
    await mongoose.disconnect();
    await mongo?.stop();
  }, 120_000);

  it("updates a runner from the panel to the panel's image, and no server stops", async () => {
    nodeId = await install("node1");
    const started = exec(
      NODE1.name,
      `docker run -d --name ${STANDIN} --label aethera.type=minecraft --entrypoint sleep ${harness.runnerImage} 86400`,
    );
    expect(started.status, started.out).toBe(0);
    const server = inspect(STANDIN)!;
    const before = inspect("aethera-runner")!;
    expect(before.Config.Image).toBe(harness.runnerImage);

    // The panel of the next build: the node's runner is one update behind.
    process.env.AETHERA_RUNNER_IMAGE = next;
    await until(
      "runner flagged",
      async () => (await nodes.listNodes()).find((n) => n.id === nodeId)?.runnerSupport === "update",
      30_000,
    );
    await updates.startRunnerUpdate(nodeId, admin);
    await until(
      "update done",
      async () => {
        const node = await NodeModel.findById(nodeId).lean();
        return !node?.update && node?.runnerImage?.endsWith(next.split("@")[1]) === true;
      },
      300_000,
    );

    const after = inspect("aethera-runner")!;
    expect(after.Id).not.toBe(before.Id);
    expect(after.Config.Image.split("@")[1]).toBe(next.split("@")[1]);
    expect(inspect("aethera-runner-old")).toBeNull();
    expect(inspect("aethera-runner-update")).toBeNull();
    // The server was not touched: the same container, started at the same time.
    expect(inspect(STANDIN)).toMatchObject({ Id: server.Id, State: { Running: true, StartedAt: server.State.StartedAt } });
    expect((await nodes.nodeState(nodeId))?.online).toBe(true);
    const logged = await ProjectLogModel.findOne({ action: "NODE_UPDATED", "details.nodeId": nodeId }).lean();
    expect(logged?.details).toMatchObject({ result: "updated", from: VERSION, to: NEXT_VERSION });
    expect(String(logged?.actor)).toBe(admin);
  }, 600_000);

  it("is updated by hand with the install command's --update, and the panel logs it", async () => {
    // Back to the first build, by hand: the panel serves the script with its image.
    process.env.AETHERA_RUNNER_IMAGE = harness.runnerImage;
    const command = setup.updateCommand()!;
    const run = await execAsync(NODE1.name, command, { timeoutMs: 300_000 });
    expect(run.status, run.out).toBe(0);
    expect(run.out).toMatch(/The servers keep running/);
    expect(inspect("aethera-runner")!.Config.Image.split("@")[1]).toBe(harness.runnerImage.split("@")[1]);
    await until(
      "by-hand update logged",
      async () => !!(await ProjectLogModel.findOne({ action: "NODE_UPDATED", "details.byHand": true }).lean()),
      120_000,
    );
    expect(inspect(STANDIN)?.State.Running).toBe(true);
    // Run again, it has nothing to do.
    const again = await execAsync(NODE1.name, command, { timeoutMs: 120_000 });
    expect(again.out).toMatch(/runs .* already/);
  }, 600_000);

  it("is removed: the key revoked, and --uninstall takes the runner and its servers' containers, not their data", async () => {
    exec(NODE1.name, "mkdir -p /home/.aethera/run/proj-standin && echo world > /home/.aethera/run/proj-standin/level.dat");
    const removed = await nodes.removeNode(nodeId, admin, { leaveData: false });
    expect(removed.uninstall).toContain("--uninstall");
    expect((await NodeModel.findById(nodeId).lean())?.state).toBe("removed");
    expect(await ProjectLogModel.findOne({ action: "NODE_REMOVED", "details.nodeId": nodeId }).lean()).toBeTruthy();

    // Nobody to ask in a script: it removes nothing without --yes.
    const asked = await execAsync(NODE1.name, removed.uninstall!, { timeoutMs: 120_000 });
    expect(asked.status).not.toBe(0);
    expect(asked.out).toMatch(/nobody to ask/i);
    expect(inspect("aethera-runner")).not.toBeNull();

    const run = await execAsync(NODE1.name, `${removed.uninstall} --yes`, { timeoutMs: 120_000 });
    expect(run.status, run.out).toBe(0);
    expect(inspect("aethera-runner")).toBeNull();
    expect(inspect(STANDIN)).toBeNull();
    expect(exec(NODE1.name, "docker volume inspect aethera-runner").status).not.toBe(0);
    expect(exec(NODE1.name, "cat /home/.aethera/run/proj-standin/level.dat").out.trim()).toBe("world");
  }, 300_000);

  it("with --purge also deletes the data and backup folders the runner was given", async () => {
    const second = await install("node1-again");
    exec(NODE1.name, "mkdir -p /home/.aethera/backup/proj-standin && echo archive > /home/.aethera/backup/proj-standin/a.tar.gz");
    const removed = await nodes.removeNode(second, admin, { leaveData: false });
    const run = await execAsync(NODE1.name, `${removed.purge} --yes`, { timeoutMs: 120_000 });
    expect(run.status, run.out).toBe(0);
    expect(inspect("aethera-runner")).toBeNull();
    expect(exec(NODE1.name, "test -e /home/.aethera/run || test -e /home/.aethera/backup").status).not.toBe(0);
  }, 600_000);
});
