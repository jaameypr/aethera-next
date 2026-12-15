import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// A CloudNet node on the panel's own machine (#64) has its ports there, used
// or not: no server of that machine gets one, whichever way it asks for it,
// and on every other host they are ports like any other.

vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => []),
  checkPortAvailable: vi.fn(async () => true),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));
const docker = vi.hoisted(() => ({ id: "engine-one" as string | null }));
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({ destroy: vi.fn(async () => {}) })),
  getDockerClient: vi.fn(async () => ({
    getContainer: () => ({
      inspect: async () => {
        throw Object.assign(new Error("no such container"), { statusCode: 404 });
      },
    }),
  })),
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));
vi.mock("@/lib/hosts", async (original) => ({
  ...(await original<typeof import("@/lib/hosts")>()),
  panelEngineId: async () => docker.id,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/services/project.service", async (original) => ({
  ...(await original<typeof import("@/lib/services/project.service")>()),
  logAction: vi.fn(async () => {}),
}));

const OWNER = new mongoose.Types.ObjectId().toString();
const BESIDE = "c".repeat(24);

let mongo: MongoMemoryServer;
let root: string;
let servers: typeof import("@/lib/services/server.service");
let checks: typeof import("@/lib/services/port-check.service");
let routing: typeof import("@/lib/routing/routing.service");
let nodes: typeof import("@/lib/nodes/node.service");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;
let counter = 0;
let nodeId = "";

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-ports-"));
  process.env.AETHERA_DATA_DIR = root;
  await (await import("@/lib/db/connection")).connectDB();
  servers = await import("@/lib/services/server.service");
  checks = await import("@/lib/services/port-check.service");
  routing = await import("@/lib/routing/routing.service");
  nodes = await import("@/lib/nodes/node.service");
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ ServerModel } = await import("@/lib/db/models/server"));
  ({ SystemSettingsModel } = await import("@/lib/db/models/system-settings"));
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "Acme",
    key: "acme",
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

async function localNode(change: Record<string, unknown> = {}) {
  const node = await NodeModel.create({
    name: `lobby-${++counter}`,
    role: "cloudnet",
    network: new mongoose.Types.ObjectId(),
    state: "active",
    createdBy: OWNER,
    local: {
      engine: "engine-one",
      hosts: ["local", BESIDE],
      proxyPort: 44950,
      servicePorts: [44955, 45954],
      memoryMaxMb: 4096,
      at: new Date(),
      ...change,
    },
  });
  nodeId = node._id.toString();
}

beforeEach(async () => {
  docker.id = "engine-one";
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
  await SystemSettingsModel.deleteMany({});
  await localNode();
});

const create = (fields: Record<string, unknown> = {}) =>
  servers.createServer(
    "acme",
    {
      name: "Survival",
      identifier: `mc-${++counter}`,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 25600,
      memory: 1024,
      ...fields,
    } as never,
    OWNER,
  );
const inUse = (port: number) => ({
  statusCode: 409,
  code: "PORT_IN_USE",
  message: `Port ${port} is kept for CloudNet on this machine`,
});

describe("a server on the panel's machine", () => {
  it.each([44955, 45500, 45954, 44950, 1410, 2812])("is not created with port %i", async (port) => {
    await expect(create({ port })).rejects.toMatchObject(inUse(port));
    expect(await ServerModel.countDocuments()).toBe(0);
  });

  it("is not created with an RCON port of CloudNet's", async () => {
    await expect(create({ rconPort: 44955 })).rejects.toMatchObject(inUse(44955));
  });

  it("does not change to one", async () => {
    const server = await create();
    await expect(servers.updateServer(String(server._id), { port: 44955 })).rejects.toMatchObject(inUse(44955));
    await expect(servers.updateServer(String(server._id), { rconPort: 44950 } as never)).rejects.toMatchObject(inUse(44950));
    expect((await ServerModel.findById(server._id).lean())?.port).toBe(25600);
  });

  it("is told so while the user types", async () => {
    expect(await servers.isPortAvailable(44955)).toBe(false);
    expect(await servers.isPortAvailable(44954)).toBe(true);
    expect(await servers.publishedPortInUse({ port: 25600, rconPort: 44950 })).toEqual({ port: 44950, protocol: "tcp" });
  });

  it("takes the ports next to them", async () => {
    await expect(create({ port: 45955 })).resolves.toBeTruthy();
    await expect(create({ port: 44954 })).resolves.toBeTruthy();
  });
});

describe("whose ports they are", () => {
  it("of every host that is this machine, and of no other", async () => {
    const taken = { port: 44960, protocol: "tcp", by: "cloudnet" };
    expect(await checks.findPortUse({ ports: [44960], quick: true })).toEqual(taken);
    expect(await checks.findPortUse({ ports: [44960], host: BESIDE, quick: true })).toEqual(taken);
    expect(await checks.findPortUse({ ports: [44960], host: "d".repeat(24), quick: true })).toBeNull();
  });

  it("over udp, the services' ports but not the proxy's", async () => {
    const ask = (port: number) => checks.findPortUse({ ports: [{ port, protocol: "udp" }], quick: true });
    expect(await ask(44960)).toEqual({ port: 44960, protocol: "udp", by: "cloudnet" });
    expect(await ask(51820)).toMatchObject({ by: "cloudnet" });
    expect(await ask(44950)).toBeNull();
  });

  it("free again once the node is removed, not when it is revoked: CloudNet may still run there", async () => {
    await nodes.revokeNode(nodeId, OWNER);
    expect(await checks.findPortUse({ ports: [44960] })).toMatchObject({ by: "cloudnet" });
    await nodes.removeNode(nodeId, OWNER, { leaveData: false });
    expect(await checks.findPortUse({ ports: [44960] })).toBeNull();
    await expect(create({ port: 44960 })).resolves.toBeTruthy();
  });

  it("not of the machine the panel moved to, and still kept while Docker does not say which it is", async () => {
    docker.id = "engine-two";
    expect(await checks.findPortUse({ ports: [44960] })).toBeNull();
    docker.id = null;
    expect(await checks.findPortUse({ ports: [44960] })).toMatchObject({ by: "cloudnet" });
  });
});

describe("the router's port", () => {
  const domain = () => routing.setPlayersDomain("local", "play.example.com", OWNER);

  it("is not taken from a proxy of CloudNet's that has it", async () => {
    await NodeModel.deleteMany({});
    await localNode({ proxyPort: 25565 });
    await expect(domain()).rejects.toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
    await expect(routing.previewPlayersDomain("local", "play.example.com")).rejects.toMatchObject({ code: "PORT_IN_USE" });
    expect(await SystemSettingsModel.countDocuments({ playersDomain: { $exists: true } })).toBe(0);
  });

  it("is the router's when the proxy is on its own port", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await domain()).toMatchObject({ domain: "play.example.com" });
    } finally {
      warn.mockRestore();
    }
  });
});
