import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// ---------------------------------------------------------------------------
// A stand-in for the Docker client: containers by id, plus a switch for
// "Docker cannot be reached".
// ---------------------------------------------------------------------------

interface FakeContainer {
  running: boolean;
  exitCode?: number;
  oomKilled?: boolean;
  labels?: Record<string, string>;
}

const containers = new Map<string, FakeContainer>();
let dockerDown = false;
let onInspect: (() => Promise<void>) | null = null;

const fakeDocker = {
  getContainer: (id: string) => ({
    inspect: async () => {
      if (onInspect) await onInspect();
      const c = containers.get(id);
      if (!c) throw Object.assign(new Error("no such container"), { statusCode: 404 });
      return {
        State: {
          Running: c.running,
          ExitCode: c.exitCode ?? 0,
          OOMKilled: !!c.oomKilled,
          Status: c.running ? "running" : "exited",
          StartedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      };
    },
  }),
  listContainers: async () =>
    [...containers.entries()]
      .filter(([, c]) => c.running)
      .map(([Id, c]) => ({ Id, State: "running", Labels: c.labels ?? {} })),
};

vi.mock("@/lib/docker/orchestrator", () => ({
  getDockerClient: vi.fn(async () => {
    if (dockerDown) throw new Error("connect ENOENT /var/run/docker.sock");
    return fakeDocker;
  }),
}));

// ---------------------------------------------------------------------------

let sync: typeof import("@/lib/docker/status-sync");
let ops: typeof import("@/lib/docker/lifecycle-ops");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  sync = await import("@/lib/docker/status-sync");
  ops = await import("@/lib/docker/lifecycle-ops");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  containers.clear();
  dockerDown = false;
  onInspect = null;
});

let counter = 0;

async function makeServer(fields: Record<string, unknown>) {
  counter += 1;
  const doc = await ServerModel.create({
    name: `Server ${counter}`,
    projectKey: "proj",
    identifier: `srv-${counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565 + counter,
    memory: 2048,
    ...fields,
  });
  return doc._id.toString();
}

/** The stored document exactly as it is in the database. */
async function stored(id: string) {
  const doc = await ServerModel.collection.findOne({
    _id: new mongoose.Types.ObjectId(id),
  });
  return doc!;
}

describe("syncServerStatus", () => {
  it("reports a server whose container died as an error, with the exit code", async () => {
    containers.set("c1", { running: false, exitCode: 1 });
    const id = await makeServer({ status: "running", containerId: "c1" });

    await sync.syncServerStatus(id);

    const doc = await stored(id);
    expect(doc.status).toBe("error");
    expect(doc.containerStatus).toBe("crashed (exit 1)");
    expect(doc.containerId).toBe("c1");
  });

  it("leaves the status alone when Docker cannot be reached", async () => {
    dockerDown = true;
    const id = await makeServer({ status: "running", containerId: "c1" });

    const observed = await sync.syncServerStatus(id);

    expect(observed).toEqual({ kind: "unavailable" });
    const doc = await stored(id);
    expect(doc.status).toBe("running");
    expect(doc.containerId).toBe("c1");
  });

  it("marks a server whose container was removed as stopped and drops the id", async () => {
    const id = await makeServer({ status: "running", containerId: "gone" });

    await sync.syncServerStatus(id);

    const doc = await stored(id);
    expect(doc.status).toBe("stopped");
    expect("containerId" in doc).toBe(false);
  });

  it("does not turn a crashed server into a stopped one", async () => {
    containers.set("c1", { running: false, exitCode: 1 });
    const id = await makeServer({
      status: "error",
      containerId: "c1",
      containerStatus: "crashed (exit 1), 3 times in a row — stopped",
    });

    await sync.syncServerStatus(id);

    const doc = await stored(id);
    expect(doc.status).toBe("error");
    expect(doc.containerStatus).toBe("crashed (exit 1), 3 times in a row — stopped");
  });

  it("does not touch a server while a stop is in progress", async () => {
    containers.set("c1", { running: true });
    const id = await makeServer({ status: "stopping", containerId: "c1" });
    const release = ops.holdLifecycleOp(id);

    try {
      await sync.syncServerStatus(id);
      expect((await stored(id)).status).toBe("stopping");
    } finally {
      release();
    }
  });

  it("resolves a stop that was abandoned by a panel restart", async () => {
    containers.set("c1", { running: true });
    containers.set("c2", { running: false, exitCode: 143 });
    const stillUp = await makeServer({ status: "stopping", containerId: "c1" });
    const wentDown = await makeServer({ status: "stopping", containerId: "c2" });

    await sync.syncServerStatus(stillUp);
    await sync.syncServerStatus(wentDown);

    expect((await stored(stillUp)).status).toBe("running");
    expect((await stored(wentDown)).status).toBe("stopped");
  });

  it("lets a stop that was requested during the check win", async () => {
    containers.set("c1", { running: false, exitCode: 1 });
    const id = await makeServer({ status: "running", containerId: "c1" });

    // The user presses stop while Docker is being asked.
    onInspect = async () => {
      await ServerModel.updateOne({ _id: id }, { $set: { status: "stopping" } });
    };

    await sync.syncServerStatus(id);

    expect((await stored(id)).status).toBe("stopping");
  });
});

describe("syncAllServerStatuses", () => {
  it("brings every server in line with Docker", async () => {
    containers.set("up", { running: true });
    containers.set("dead", { running: false, exitCode: 137, oomKilled: true });
    const thoughtStopped = await makeServer({ status: "stopped", containerId: "up" });
    const thoughtRunning = await makeServer({ status: "running", containerId: "dead" });
    const interrupted = await makeServer({ status: "starting" });

    await sync.syncAllServerStatuses();

    expect((await stored(thoughtStopped)).status).toBe("running");
    expect((await stored(thoughtRunning)).containerStatus).toBe("out of memory (exit 137)");
    const third = await stored(interrupted);
    expect(third.status).toBe("error");
    expect(third.containerStatus).toBe("start was interrupted");
  });

  it("links a running container back to the server that lost track of it", async () => {
    const id = await makeServer({ status: "stopped", identifier: "lost" });
    containers.set("orphan", {
      running: true,
      labels: { "aethera.project": "proj", "aethera.identifier": "lost" },
    });

    await sync.syncAllServerStatuses();

    const doc = await stored(id);
    expect(doc.status).toBe("running");
    expect(doc.containerId).toBe("orphan");
  });

  it("does not adopt a container while its server is being started", async () => {
    const id = await makeServer({ status: "stopped", identifier: "busy" });
    containers.set("fresh", {
      running: true,
      labels: { "aethera.project": "proj", "aethera.identifier": "busy" },
    });
    const release = ops.holdLifecycleOp(id);

    try {
      await sync.syncAllServerStatuses();
      expect("containerId" in (await stored(id))).toBe(false);
    } finally {
      release();
    }
  });
});
