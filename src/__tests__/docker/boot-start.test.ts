import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Servers that are to be running whenever the host is: started by the panel
// when it comes up right after the host did.

const mockStartServer = vi.fn();
vi.mock("@/lib/services/server.service", () => ({
  startServer: (serverId: string, actorId: string) => mockStartServer(serverId, actorId),
}));

const mockSyncAll = vi.fn();
vi.mock("@/lib/docker/status-sync", () => ({
  syncAllServerStatuses: () => mockSyncAll(),
}));

let dockerUp = true;
vi.mock("@/lib/docker/orchestrator", () => ({
  getDockerClient: vi.fn(async () => ({
    ping: async () => {
      if (!dockerUp) throw new Error("connect ENOENT /var/run/docker.sock");
      return "OK";
    },
  })),
}));

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let startServersAfterHostBoot: typeof import("@/lib/docker/boot-start").startServersAfterHostBoot;

let mongo: MongoMemoryServer;
const OWNER_ID = new mongoose.Types.ObjectId().toString();
const PROJECT_KEY = "boot-project";

/** The host came up a minute ago. */
const JUST_BOOTED = 60;
/** The host has been up for a day: the panel itself was restarted or updated. */
const UP_FOR_A_DAY = 24 * 60 * 60;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ({ startServersAfterHostBoot } = await import("@/lib/docker/boot-start"));

  await (await import("@/lib/db/connection")).connectDB();
  await ProjectModel.create({ name: "Boot", key: PROJECT_KEY, owner: OWNER_ID, members: [] });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let port = 25565;

beforeEach(async () => {
  await ServerModel.deleteMany({});
  port = 25565;
  dockerUp = true;
  mockStartServer.mockReset();
  mockStartServer.mockResolvedValue({ containerId: "c" });
  mockSyncAll.mockReset();
  mockSyncAll.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function addServer(identifier: string, fields: Record<string, unknown> = {}): Promise<string> {
  // Through the collection: also stores fields the model no longer has.
  const { insertedId } = await ServerModel.collection.insertOne({
    name: identifier,
    projectKey: PROJECT_KEY,
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    status: "stopped",
    port: port++,
    memory: 2048,
    env: {},
    properties: {},
    access: [],
    startOnBoot: false,
    createdAt: new Date(Date.now() + port),
    updatedAt: new Date(),
    ...fields,
  });
  return insertedId.toString();
}

const started = () => mockStartServer.mock.calls.map(([serverId]) => serverId);

describe("starting servers after the host has booted", () => {
  it("starts a stopped server that is set to start with the host, in its project owner's name", async () => {
    const serverId = await addServer("lobby", { startOnBoot: true });

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(mockStartServer).toHaveBeenCalledTimes(1);
    expect(mockStartServer).toHaveBeenCalledWith(serverId, OWNER_ID);
  });

  it("leaves a server alone that is on its way to another host: the move starts it", async () => {
    await addServer("moving", {
      startOnBoot: true,
      move: { id: new mongoose.Types.ObjectId(), to: new mongoose.Types.ObjectId().toString(), since: new Date() },
    });

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(mockStartServer).not.toHaveBeenCalled();
  });

  it("leaves a server alone that is not set to start with the host", async () => {
    await addServer("survival");

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(mockStartServer).not.toHaveBeenCalled();
  });

  it('does not take the old "start immediately" tick of the create dialog for it', async () => {
    // That tick was stored as "autoStart" and was set for nearly every server:
    // acting on it would start every stopped server after a reboot.
    await addServer("old", { autoStart: true });

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(mockStartServer).not.toHaveBeenCalled();
  });

  it("does nothing when the panel was restarted on a host that has long been up", async () => {
    // A panel update must not start servers that were stopped on purpose.
    await addServer("lobby", { startOnBoot: true });

    await startServersAfterHostBoot(UP_FOR_A_DAY);

    expect(mockStartServer).not.toHaveBeenCalled();
    expect(mockSyncAll).not.toHaveBeenCalled();
  });

  it("first finds out what Docker has already brought back up", async () => {
    // Docker restarts what was running when the host went down. The stored
    // status may still say "stopped" from the shutdown.
    const back = await addServer("back", { startOnBoot: true, containerId: "c-back" });
    const down = await addServer("down", { startOnBoot: true });
    mockSyncAll.mockImplementation(async () => {
      await ServerModel.updateOne({ _id: back }, { $set: { status: "running" } });
    });

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(started()).toEqual([down]);
  });

  it("does not start a server the panel stopped because it kept crashing", async () => {
    await addServer("broken", {
      startOnBoot: true,
      status: "error",
      crash: { count: 3, firstAt: new Date(), lastAt: new Date(), lastExitCode: 1, halted: true },
    });

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(mockStartServer).not.toHaveBeenCalled();
  });

  it("starts them one after another, not all at once", async () => {
    const first = await addServer("first", { startOnBoot: true });
    const second = await addServer("second", { startOnBoot: true });
    let finishFirst!: () => void;
    mockStartServer.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishFirst = resolve)),
    );

    const done = startServersAfterHostBoot(JUST_BOOTED);
    await vi.waitFor(() => expect(started()).toEqual([first]));

    // Still alone while the first one is coming up.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started()).toEqual([first]);

    finishFirst();
    await done;
    expect(started()).toEqual([first, second]);
  });

  it("goes on with the next server when one cannot be started", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await addServer("first", { startOnBoot: true });
    const second = await addServer("second", { startOnBoot: true });
    mockStartServer.mockRejectedValueOnce(new Error("port is already allocated"));

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(started()).toEqual([first, second]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("first");
  });

  it("starts nothing while Docker cannot be reached, and says so", async () => {
    // A start would fail and leave every one of these servers in "error".
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await addServer("lobby", { startOnBoot: true });
    dockerUp = false;

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(mockStartServer).not.toHaveBeenCalled();
    expect(String(warn.mock.calls[0][0])).toContain("Docker is not reachable");
  });

  it("skips a server whose project is gone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await addServer("orphan", { startOnBoot: true, projectKey: "deleted-project" });
    const lobby = await addServer("lobby", { startOnBoot: true });

    await startServersAfterHostBoot(JUST_BOOTED);

    expect(started()).toEqual([lobby]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
