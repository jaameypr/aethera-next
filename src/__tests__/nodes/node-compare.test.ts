import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { fakeHost } from "./harness/fake-host";

// A node whose runner connects and then reports that the node booted: the
// compare of the node (with its pass over the kept containers), and the boot
// start that follows the report. Each node is a fake host.

const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const online = vi.hoisted(() => ({ ids: new Set<string>() }));

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => hosts.byId.get("local"),
    hostFor: (record: { host?: string | null } | null | undefined) =>
      hosts.byId.get(!record?.host ? "local" : record.host) ?? real.hostFor(record),
    startLocalRouting: vi.fn(async () => {}),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => online.ids.has(id),
}));
// The node's list and its questions go nowhere: no runner here.
vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async () => ({})),
}));

let mongo: MongoMemoryServer;
let listener: typeof import("@/lib/docker/event-listener");
let alone: typeof import("@/lib/nodes/alone");
let bootStart: typeof import("@/lib/docker/boot-start");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;

const OWNER = new mongoose.Types.ObjectId();
const PROJECT = "proj";
let counter = 0;

async function makeNode() {
  counter += 1;
  const node = await NodeModel.create({ name: `node-${counter}`, state: "active", createdBy: OWNER, runnerProtocol: 3 });
  const id = node._id.toString();
  const fake = fakeHost(`node-${counter}`);
  hosts.byId.set(id, fake.host);
  online.ids.add(id);
  return { id, fake };
}

async function makeServer(host: string, fields: Record<string, unknown> = {}) {
  counter += 1;
  return ServerModel.create({
    name: `s${counter}`,
    projectKey: PROJECT,
    identifier: `s${counter}`,
    runtime: "minecraft",
    serverType: "vanilla",
    version: "1.21.4",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 21000 + counter,
    memory: 1024,
    status: "stopped",
    access: [],
    host,
    ...fields,
  });
}

/** A stopped server of the node that kept its container, made from its settings as they were before a change. */
async function keptOutdated(node: { id: string; fake: ReturnType<typeof fakeHost> }, fields: Record<string, unknown> = {}) {
  const { deployConfigFromDoc } = await import("@/lib/docker/helpers");
  const { fingerprintDataDir, serverRef } = await import("@/lib/hosts");
  const { toContainerSpec } = await import("@/host/container-spec");
  const made = await makeServer(node.id, fields);
  const server = made.toObject();
  const { containerId } = await node.fake.host.containers.deploy(
    serverRef(server),
    toContainerSpec(deployConfigFromDoc(server, fingerprintDataDir(server))),
  );
  await node.fake.host.containers.stop(containerId, 10);
  await ServerModel.updateOne(
    { _id: made._id },
    { $set: { status: "stopped", containerId, containerStatus: "exited", memory: 2048 } },
  );
  return { serverId: made._id.toString(), containerId };
}

/** Holds the node's next container removal until `release`. */
function holdRemoval(fake: ReturnType<typeof fakeHost>) {
  const remove = fake.host.containers.remove;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  let armed = true;
  fake.host.containers.remove = async (id, how) => {
    if (armed) {
      armed = false;
      reach();
      await released;
    }
    return remove(id, how);
  };
  return { reached, release };
}

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  listener = await import("@/lib/docker/event-listener");
  alone = await import("@/lib/nodes/alone");
  bootStart = await import("@/lib/docker/boot-start");
  await ServerModel.syncIndexes();
  await ProjectModel.create({ name: "Proj", key: PROJECT, owner: OWNER, members: [] });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
  hosts.byId.clear();
  online.ids.clear();
  alone.forgetAutonomy();
  alone.forgetTaken();
  hosts.byId.set("local", fakeHost("local").host);
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("a node that connects and reports its boot", () => {
  it("starts the servers that start with the host after the pass, so one whose kept container went runs", async () => {
    const node = await makeNode();
    const { serverId, containerId } = await keptOutdated(node, { startOnBoot: true });
    const removal = holdRemoval(node.fake);

    // The runner connects: the node is compared, and its pass removes the outdated container.
    const connected = listener.compareNode(node.id);
    await removal.reached;
    // Its report of the boot comes meanwhile, as the report route takes it.
    let started = false;
    const report = alone.takeReport(
      node.id,
      [{ id: `${"B".repeat(21)}1`, type: "booted", at: Date.now() }],
      {
        compare: listener.compareNode,
        bootStart: async (id) => {
          await bootStart.startServersAfterNodeBoot(id);
          started = true;
        },
      },
      "session-1",
    );
    // Time for a boot start that does not wait for the pass: it would find
    // the server stopping, and leave it. One that waits cannot end before.
    await Promise.race([report, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    removal.release();
    await connected;
    await report;

    expect(started).toBe(true);
    expect(node.fake.containers.has(containerId)).toBe(false);
    const after = await ServerModel.findById(serverId).lean();
    expect(after?.status).toBe("running");
    expect(after?.containerId).toBeTruthy();
    expect(node.fake.containers.get(after!.containerId!)?.running).toBe(true);
  });

  it("compares one node once at a time: calls that come meanwhile are one compare after it", async () => {
    const node = await makeNode();
    await keptOutdated(node);
    const removal = holdRemoval(node.fake);
    let looks = 0;
    const list = node.fake.host.containers.listRunningServers;
    node.fake.host.containers.listRunningServers = async () => {
      looks += 1;
      return list();
    };

    const first = listener.compareNode(node.id);
    await removal.reached;
    expect(looks).toBe(1);
    const more = [listener.compareNode(node.id), listener.compareNode(node.id)];
    // Neither looks at the node while the first is still at it.
    await Promise.race([Promise.all(more), new Promise((resolve) => setTimeout(resolve, 500))]);
    expect(looks).toBe(1);
    removal.release();
    await Promise.all([first, ...more]);

    expect(looks).toBe(2);
  });
});
