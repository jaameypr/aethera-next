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
let servers: typeof import("@/lib/services/server.service");
let outbox: typeof import("@/lib/nodes/outbox");
let leaveList: typeof import("@/lib/nodes/leave-list");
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

/** A stopped server of the node that kept its container, made from its settings as they are. */
async function keptCurrent(node: { id: string; fake: ReturnType<typeof fakeHost> }, fields: Record<string, unknown> = {}) {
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
  await ServerModel.updateOne({ _id: made._id }, { $set: { status: "stopped", containerId, containerStatus: "exited" } });
  return { serverId: made._id.toString(), identifier: made.identifier, containerId };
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
  servers = await import("@/lib/services/server.service");
  outbox = await import("@/lib/nodes/outbox");
  leaveList = await import("@/lib/nodes/leave-list");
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

  it("compares again after a compare that failed, and a report whose compare failed starts nothing", async () => {
    const node = await makeNode();
    const autonomy = () =>
      vi.mocked(outbox.sendOrder).mock.calls.filter(([id, type]) => id === node.id && type === "node.autonomy");
    let fail = true;
    vi.mocked(outbox.sendOrder).mockImplementation(async (_id, type) => {
      if (type === "node.autonomy" && fail) {
        fail = false;
        throw new Error("the node did not answer");
      }
      return {};
    });
    try {
      let started = false;
      const report = alone.takeReport(
        node.id,
        [{ id: `${"F".repeat(21)}1`, type: "booted", at: Date.now() }],
        { compare: listener.compareNode, bootStart: async () => void (started = true) },
        "session-1",
      );

      await expect(report).rejects.toThrow("the node did not answer");
      expect(started).toBe(false);
      const before = autonomy().length;
      await expect(listener.compareNode(node.id)).resolves.toBeUndefined();
      expect(autonomy().length).toBe(before + 1);
    } finally {
      vi.mocked(outbox.sendOrder).mockImplementation(async () => ({}));
    }
  });

  it("compares anew once the compares before it are done, not with what one of them saw", async () => {
    const node = await makeNode();
    let looks = 0;
    const list = node.fake.host.containers.listRunningServers;
    node.fake.host.containers.listRunningServers = async () => {
      looks += 1;
      return list();
    };

    await listener.compareNode(node.id);
    await listener.compareNode(node.id);

    expect(looks).toBe(2);
  });
});

describe("a node's list of what it starts at a boot", () => {
  it("is sent one at a time, so an older list never reaches the node after a newer one", async () => {
    const node = await makeNode();
    // In error: off the list, until its user starts it again.
    const made = await makeServer(node.id, { startOnBoot: true, status: "error" });
    const delivered: string[][] = [];
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    vi.mocked(outbox.sendOrder).mockImplementation(async (_id, type, payload) => {
      if (type !== "node.autonomy") return {};
      const servers = (payload as { list: { servers: { identifier: string }[] } }).list.servers;
      // The first list is slow to reach the node.
      if (first) {
        first = false;
        reach();
        await released;
      }
      delivered.push(servers.map((s) => s.identifier));
      return {};
    });
    try {
      const older = alone.syncAutonomy(node.id);
      await reached;
      // Its user starts it meanwhile: back on the list.
      await ServerModel.updateOne({ _id: made._id }, { $set: { status: "stopped" } });
      const newer = alone.syncAutonomy(node.id);
      await Promise.race([newer, new Promise((resolve) => setTimeout(resolve, 500))]);
      release();
      await Promise.all([older, newer]);

      expect(delivered.at(-1)).toEqual([made.identifier]);
    } finally {
      vi.mocked(outbox.sendOrder).mockImplementation(async () => ({}));
    }
  });

  it("is sent again by the next sync after a forced send that failed", async () => {
    const node = await makeNode();
    await makeServer(node.id, { startOnBoot: true });
    await alone.syncAutonomy(node.id);
    const autonomy = () =>
      vi.mocked(outbox.sendOrder).mock.calls.filter(([id, type]) => id === node.id && type === "node.autonomy").length;
    vi.mocked(outbox.sendOrder).mockImplementationOnce(async () => {
      throw new Error("the node did not answer");
    });

    // The compare after the runner connected forces its send, which fails.
    await expect(alone.syncAutonomy(node.id, true)).rejects.toThrow("the node did not answer");
    const before = autonomy();
    // The minute sync: the list did not change, but the node may not have it.
    await alone.syncAutonomy(node.id);

    expect(autonomy()).toBe(before + 1);
  });
});

describe("a server of a node that goes to error with its container kept", () => {
  /** The servers on the list of what the node starts at a boot, as it was sent last. */
  function sentList(nodeId: string): string[] {
    const sent = vi
      .mocked(outbox.sendOrder)
      .mock.calls.filter(([node, type]) => node === nodeId && type === "node.autonomy");
    const last = sent.at(-1)?.[2] as { list: { servers: { identifier: string }[] } } | undefined;
    return last?.list.servers.map((s) => s.identifier) ?? [];
  }

  /** A running server of the node, set to start with it, whose node has its list. */
  async function runningOnNode() {
    const { serverRef } = await import("@/lib/hosts");
    const node = await makeNode();
    const made = await makeServer(node.id, { startOnBoot: true });
    const { containerId } = await node.fake.host.containers.deploy(serverRef(made.toObject()), {});
    await ServerModel.updateOne({ _id: made._id }, { $set: { status: "running", containerId } });
    await alone.syncAutonomy(node.id);
    expect(sentList(node.id)).toEqual([made.identifier]);
    return { node, serverId: made._id.toString(), identifier: made.identifier, containerId };
  }

  const died = (containerId: string, labels: Record<string, string>, exitCode: number, at: number) => ({
    action: "die",
    actor: { id: containerId, attributes: { ...labels, exitCode: String(exitCode) } },
    timestamp: new Date(at),
  });

  beforeEach(() => {
    vi.mocked(outbox.sendOrder).mockClear();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("leaves the node's start list at once when its soft stop fails", async () => {
    const { node, serverId } = await runningOnNode();
    node.fake.host.containers.stop = async () => {
      throw new Error("docker did not answer");
    };

    await expect(servers.softStopServer(serverId, OWNER.toString())).rejects.toThrow("docker did not answer");
    await leaveList.nodeListsSent();

    expect((await ServerModel.findById(serverId).lean())?.status).toBe("error");
    expect(sentList(node.id)).toEqual([]);
  });

  it("leaves it at once when the container of an in-game /stop cannot be checked", async () => {
    const { node, serverId, containerId } = await runningOnNode();
    const container = node.fake.containers.get(containerId)!;
    container.running = false;
    node.fake.host.containers.inspect = async () => {
      throw new Error("docker did not answer");
    };

    await listener.handleContainerEvent(died(containerId, container.labels, 0, Date.now()), node.id);
    await leaveList.nodeListsSent();

    expect((await ServerModel.findById(serverId).lean())?.status).toBe("error");
    expect(sentList(node.id)).toEqual([]);
  });

  it("leaves it at once when the panel halts its crash loop", async () => {
    const { node, serverId, containerId } = await runningOnNode();
    const container = node.fake.containers.get(containerId)!;
    const now = Date.now();

    for (let n = 0; n < 3; n++) {
      await listener.handleContainerEvent(died(containerId, container.labels, 1, now - 3_000 + n * 1_000), node.id);
    }
    await leaveList.nodeListsSent();

    const after = await ServerModel.findById(serverId).lean();
    expect(after?.status).toBe("error");
    expect(after?.crash?.halted).toBe(true);
    expect(sentList(node.id)).toEqual([]);
  });

  it("leaves it at once when its node reports that it stopped the server's crash loop", async () => {
    const { node, serverId, identifier, containerId } = await runningOnNode();
    // The runner stopped the loop while the panel was away; the stop ended cleanly.
    const container = node.fake.containers.get(containerId)!;
    Object.assign(container, { running: false, exitCode: 0 });
    const now = Date.now();

    await alone.takeReport(
      node.id,
      [
        {
          id: `${"C".repeat(21)}1`,
          type: "crash-stopped",
          at: now,
          server: { projectKey: PROJECT, identifier },
          containerId,
          count: 3,
          exitCode: 1,
          oom: false,
          firstAt: now - 3_000,
        },
      ],
      { compare: listener.compareNode, bootStart: async () => {} },
      "session-1",
    );
    await leaveList.nodeListsSent();

    expect((await ServerModel.findById(serverId).lean())?.crash?.halted).toBe(true);
    expect(sentList(node.id)).toEqual([]);
  });

  it("leaves it at once when the start of its kept container fails, which keeps the container", async () => {
    const node = await makeNode();
    const { serverId, identifier, containerId } = await keptCurrent(node, { startOnBoot: true });
    await alone.syncAutonomy(node.id);
    expect(sentList(node.id)).toEqual([identifier]);
    node.fake.host.containers.start = async () => {
      throw new Error("docker did not answer");
    };

    await expect(servers.startServer(serverId, OWNER.toString())).rejects.toThrow("docker did not answer");
    await leaveList.nodeListsSent();

    const after = await ServerModel.findById(serverId).lean();
    expect(after?.status).toBe("error");
    expect(after?.containerId).toBe(containerId);
    expect(sentList(node.id)).toEqual([]);
  });

  it("leaves it at once when a sync finds that its container ended with an error", async () => {
    const { node, serverId, containerId } = await runningOnNode();
    Object.assign(node.fake.containers.get(containerId)!, { running: false, exitCode: 1 });
    const { syncServerStatus } = await import("@/lib/docker/status-sync");

    await syncServerStatus(serverId);
    await leaveList.nodeListsSent();

    expect((await ServerModel.findById(serverId).lean())?.status).toBe("error");
    expect(sentList(node.id)).toEqual([]);
  });

  it("holds neither the stop's error nor the server while its node is slow to take the list", async () => {
    const { isLifecycleOpActive } = await import("@/lib/docker/lifecycle-ops");
    const { node, serverId } = await runningOnNode();
    node.fake.host.containers.stop = async () => {
      throw new Error("docker did not answer");
    };
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    vi.mocked(outbox.sendOrder).mockImplementation(async (_id, type) => {
      if (type === "node.autonomy") await answered;
      return {};
    });
    try {
      const stop = servers.softStopServer(serverId, OWNER.toString()).then(
        () => "stopped",
        (err: Error) => err.message,
      );
      const outcome = await Promise.race([stop, new Promise((resolve) => setTimeout(() => resolve("waiting"), 2_000))]);

      expect(outcome).toBe("docker did not answer");
      expect(isLifecycleOpActive(serverId)).toBe(false);
    } finally {
      answer();
      vi.mocked(outbox.sendOrder).mockImplementation(async () => ({}));
      await leaveList.nodeListsSent();
    }
    expect(sentList(node.id)).toEqual([]);
  });
});
