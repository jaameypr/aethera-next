import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// A public module gets a host port from 4000 up. It must not be one that a
// game server of the machine has (its game or RCON port), nor one a module
// has, nor one the machine answers as taken (#module ports).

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
  moduleManager.forgetHandedOutPorts();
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

describe("the host port of a public module (allocateHostPort)", () => {
  it("is 4000 when nothing has it", async () => {
    expect(await moduleManager.allocateHostPort()).toBe(4000);
  });

  it("skips the ports other modules have", async () => {
    await InstalledModuleModel.collection.insertOne({ moduleId: "a", assignedPort: 4000 });
    expect(await moduleManager.allocateHostPort()).toBe(4001);
  });

  it("skips a port a game server of the machine has: its game port, its RCON port", async () => {
    await server({ port: 4000 });
    await server({ rconPort: 4001 });
    expect(await moduleManager.allocateHostPort()).toBe(4002);
  });

  it("does not take a port of a server on a node: that is another machine", async () => {
    await server({ port: 4000, host: new mongoose.Types.ObjectId().toString() });
    expect(await moduleManager.allocateHostPort()).toBe(4000);
  });

  it("skips a port the machine answers as taken", async () => {
    busy.add(4000);
    expect(await moduleManager.allocateHostPort()).toBe(4001);
  });

  it("gives two modules that ask at once two ports, not the same", async () => {
    const [a, b] = await Promise.all([moduleManager.allocateHostPort(), moduleManager.allocateHostPort()]);
    // Neither is written into a record yet: the one handed out is not handed out again.
    expect(new Set([a, b]).size).toBe(2);
  });

  it("gives up with a clear text when no port is free in the range it looks in", async () => {
    for (let p = 4000; p < 4000 + 2000; p++) busy.add(p);
    await expect(moduleManager.allocateHostPort()).rejects.toThrow(/no free port/i);
  });
});
