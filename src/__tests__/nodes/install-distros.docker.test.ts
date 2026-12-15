import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import {
  CA_FILE,
  DEBIAN_IMAGE,
  PANEL_PORT,
  UBUNTU_IMAGE,
  exec,
  execAsync,
  machine,
  removeMachine,
  up,
  type Harness,
} from "./harness/harness";
import { TestPanel, runnerRoutes } from "./harness/test-panel";
import { nodeMaker } from "./maker";

// The install command on plain Debian and Ubuntu machines without Docker,
// against the test panel over https: the only question it asks is whether
// to install Docker; no stops it without a trace; yes on a fresh Ubuntu ends
// in an online node. Opt in, it downloads Docker from get.docker.com:
//
//   NODES_TEST_DISTROS=1 npx vitest run src/__tests__/nodes/install-distros.docker.test.ts

const ENABLED = process.env.NODES_TEST_DISTROS === "1";

const DEBIAN = { name: "nodes-test-debian", image: DEBIAN_IMAGE, ip: "172.31.250.23" };
const UBUNTU = { name: "nodes-test-ubuntu", image: UBUNTU_IMAGE, ip: "172.31.250.22", volume: "nodes-test-ubuntu-docker" };

let harness: Harness;
let mongo: MongoMemoryServer;
let panel: TestPanel;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
const admin = new mongoose.Types.ObjectId().toString();

/** The command as the panel shows it, typed into a terminal, answering the questions it asks. */
function typed(container: string, command: string, answers: string, timeoutMs = 120_000) {
  const quoted = `${command} --ca-cert ${CA_FILE}`.replace(/'/g, "'\\''");
  return execAsync(container, `script -qec '${quoted}' /dev/null`, { input: answers, timeoutMs });
}

const questions = (out: string) => out.match(/\[y\/N\]/g)?.length ?? 0;

describe.skipIf(!ENABLED)("the install command on a plain Debian and Ubuntu", () => {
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
    panel = new TestPanel({ host: harness.listenHost, port: PANEL_PORT, cert: harness.cert, key: harness.key, routes: await runnerRoutes() });
    await panel.start();
    machine(DEBIAN.name, DEBIAN.image, DEBIAN.ip);
    machine(UBUNTU.name, UBUNTU.image, UBUNTU.ip, { systemd: true, dockerVolume: UBUNTU.volume });
  }, 30 * 60_000);

  afterAll(async () => {
    await panel?.stop();
    (await import("@/lib/nodes/presence")).forgetAll();
    removeMachine(DEBIAN.name);
    removeMachine(UBUNTU.name, UBUNTU.volume);
    await mongoose.disconnect();
    await mongo?.stop();
  }, 120_000);

  it("Debian, nobody at a terminal: installs nothing and says what to do", async () => {
    const { token } = await nodes.addNode("debian-quiet", await nodeMaker(admin));
    const run = await execAsync(DEBIAN.name, `${setup.installCommand(harness.panelUrl, token)} --ca-cert ${CA_FILE}`);
    expect(run.status).not.toBe(0);
    expect(run.out).toMatch(/nobody to ask/);
    expect(exec(DEBIAN.name, "command -v docker || test -e /home/.aethera").status).not.toBe(0);
  });

  it("Debian: asks whether to install Docker, and at no stops without a trace", async () => {
    const { token } = await nodes.addNode("debian-no", await nodeMaker(admin));
    const run = await typed(DEBIAN.name, setup.installCommand(harness.panelUrl, token), "n\n");
    expect(questions(run.out)).toBe(1);
    expect(run.out).toMatch(/A node needs Docker/);
    expect(run.status).not.toBe(0);
    expect(exec(DEBIAN.name, "command -v docker || test -e /home/.aethera").status).not.toBe(0);
  });

  it("a fresh Ubuntu: one command, one question (Docker), then an online node", async () => {
    const { nodeId, token } = await nodes.addNode("ubuntu", await nodeMaker(admin));
    const run = await typed(UBUNTU.name, setup.installCommand(harness.panelUrl, token), "y\n", 900_000);
    expect(questions(run.out)).toBe(1);
    expect(run.out).toMatch(/The runner runs/);
    expect(run.status).toBe(0);
    const end = Date.now() + 60_000;
    while (!(await nodes.nodeState(nodeId))?.online) {
      if (Date.now() > end) throw new Error("ubuntu did not come online");
      await new Promise((r) => setTimeout(r, 500));
    }
    expect((await nodes.nodeState(nodeId))?.state).toBe("active");
  }, 1_000_000);
});
