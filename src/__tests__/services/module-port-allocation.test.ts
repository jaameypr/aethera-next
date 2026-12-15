import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// A public module gets a host port from 4000 up. It must not be one that a
// game server of the machine has (its game or RCON port), nor one a module
// has, nor one the machine answers as taken (#module ports). It is written to
// the module's record before its container is made, and stays its own from
// then on, whether it runs or not.

// The machine's own probe: ports in `busy` are taken by something the panel does not know.
const busy = new Set<number>();
vi.mock("@/lib/hosts", async () => {
  const actual = await vi.importActual<typeof import("@/lib/hosts")>("@/lib/hosts");
  return {
    ...actual,
    hostFor: () => ({
      ports: { check: async (port: number) => (busy.has(port) ? { status: "taken", by: "listener" } : { status: "free" }) },
    }),
  };
});

const mockDeploy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({ deploy: mockDeploy })),
  getDockerClient: vi.fn(async () => ({})),
}));

let moduleManager: typeof import("@/lib/services/module-manager.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  moduleManager = await import("@/lib/services/module-manager.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  InstalledModuleModel = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  busy.clear();
  mockDeploy.mockReset();
  mockDeploy.mockResolvedValue({ containerId: "c" });
  await ServerModel.deleteMany({});
  await InstalledModuleModel.deleteMany({});
});

let counter = 0;
async function server(over: Record<string, unknown>) {
  counter++;
  return ServerModel.create({
    name: `s${counter}`,
    projectKey: "proj",
    identifier: `s${counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565 + counter,
    memory: 1024,
    serverType: "paper",
    ...over,
  });
}

/** A module's record, as an install writes it before its container is made. */
async function moduleRecord(moduleId: string, over: Record<string, unknown> = {}) {
  await InstalledModuleModel.create({
    moduleId,
    name: moduleId,
    version: "1.0.0",
    type: "docker",
    exposure: "public",
    status: "stopped",
    manifest: { id: moduleId, name: moduleId, version: "1.0.0", type: "docker", exposure: "public", docker: { image: `ghcr.io/x/${moduleId}`, port: 3000 } },
    installedBy: new mongoose.Types.ObjectId(),
    ...over,
  });
}
const portOf = async (moduleId: string) => (await InstalledModuleModel.findOne({ moduleId }).lean())?.assignedPort;
/** The host port the last container was made with. */
const publishedBy = () => (mockDeploy.mock.lastCall![0] as { ports: { host?: number }[] }).ports[0].host;

describe("the host port of a public module (takeModulePort)", () => {
  it("is 4000 when nothing has it, and is in its record at once", async () => {
    await moduleRecord("a");
    expect(await moduleManager.takeModulePort("a")).toBe(4000);
    expect(await portOf("a")).toBe(4000);
  });

  it("skips the ports other modules have", async () => {
    await moduleRecord("a", { assignedPort: 4000 });
    await moduleRecord("b");
    expect(await moduleManager.takeModulePort("b")).toBe(4001);
  });

  it("skips a port a game server of the machine has: its game port, its RCON port", async () => {
    await server({ port: 4000 });
    await server({ rconPort: 4001 });
    await moduleRecord("a");
    expect(await moduleManager.takeModulePort("a")).toBe(4002);
  });

  it("does not take a port of a server on a node: that is another machine", async () => {
    await server({ port: 4000, host: new mongoose.Types.ObjectId().toString() });
    await moduleRecord("a");
    expect(await moduleManager.takeModulePort("a")).toBe(4000);
  });

  it("skips a port the machine answers as taken", async () => {
    busy.add(4000);
    await moduleRecord("a");
    expect(await moduleManager.takeModulePort("a")).toBe(4001);
  });

  it("gives two modules that ask at once two ports, not the same", async () => {
    await moduleRecord("a");
    await moduleRecord("b");
    const ports = await Promise.all([moduleManager.takeModulePort("a"), moduleManager.takeModulePort("b")]);
    expect(ports.sort()).toEqual([4000, 4001]);
  });

  it("stays the one it has, while nothing else took it", async () => {
    await moduleRecord("a", { assignedPort: 4007 });
    expect(await moduleManager.takeModulePort("a")).toBe(4007);
    busy.add(4007);
    expect(await moduleManager.takeModulePort("a")).toBe(4000);
    expect(await portOf("a")).toBe(4000);
  });

  it("gives up with a clear text when no port is free in the range it looks in", async () => {
    for (let p = 4000; p < 4000 + 2000; p++) busy.add(p);
    await moduleRecord("a");
    await expect(moduleManager.takeModulePort("a")).rejects.toThrow(/no free port/i);
    expect(await portOf("a")).toBeUndefined();
  });
});

describe("the port of a module whose container is being made", () => {
  it("is its own from before its image is pulled: no server, and no other module, gets it meanwhile", async () => {
    const { findPortUse } = await import("@/lib/services/port-check.service");
    await moduleRecord("a");
    await moduleRecord("b");
    mockDeploy.mockImplementationOnce(async () => {
      expect(await portOf("a")).toBe(4000);
      expect(await findPortUse({ ports: [4000] })).toMatchObject({ by: "module" });
      expect(await moduleManager.takeModulePort("b")).toBe(4001);
      return { containerId: "c1" };
    });
    expect(await moduleManager.startModule("a")).toMatchObject({ status: "running", assignedPort: 4000 });
    expect(publishedBy()).toBe(4000);
  });

  it("is given back when it could not be made", async () => {
    await moduleRecord("a");
    mockDeploy.mockRejectedValueOnce(new Error("pull failed"));
    await expect(moduleManager.startModule("a")).rejects.toThrow("pull failed");
    expect(await portOf("a")).toBeUndefined();
  });

  it("stays the module's while it is stopped, and it starts with it again", async () => {
    await moduleRecord("a", { assignedPort: 4003 });
    await server({ port: 4000 });
    expect(await moduleManager.startModule("a")).toMatchObject({ assignedPort: 4003 });
    expect(publishedBy()).toBe(4003);
    // A start that fails does not take from it what it had.
    await InstalledModuleModel.updateOne({ moduleId: "a" }, { $set: { status: "stopped" }, $unset: { containerId: 1 } });
    mockDeploy.mockRejectedValueOnce(new Error("pull failed"));
    await expect(moduleManager.startModule("a")).rejects.toThrow("pull failed");
    expect(await portOf("a")).toBe(4003);
    // Nor does making it anew.
    expect(await moduleManager.reinstallModule("a")).toMatchObject({ assignedPort: 4003 });
  });
});
