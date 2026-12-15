import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { CLOUDNET_VERSION } from "@/lib/nodes/cloudnet-pins";

// A network is the record a CloudNet node belongs to (#56, #57): a name, a
// key like a project's, and who made it. Until clusters, a network has one
// live node.

let mongo: MongoMemoryServer;
let networks: typeof import("@/lib/networks/network.service");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
const owner = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  networks = await import("@/lib/networks/network.service");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  await NetworkModel.syncIndexes();
  await NodeModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NetworkModel.deleteMany({});
  await NodeModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
});

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err.statusCode;
    throw err;
  }
  return 0;
}

describe("a network's key", () => {
  // The project key's rule (project.service.ts KEY_REGEX), and 2 to 32 characters.
  it.each(["lobby", "a1", "my-net", "net-2-eu", "x".repeat(32), "00"])("takes %j", (key) => {
    expect(networks.NETWORK_KEY.test(key)).toBe(true);
    expect(networks.isNetworkKey(key)).toBe(true);
  });

  it.each(["", "a", "-a", "a-", "a--b", "Lobby", "a_b", "a.b", "a b", "ä1", "x".repeat(33)])("refuses %j", (key) => {
    expect(networks.isNetworkKey(key)).toBe(false);
  });

  it("is the project key's pattern", () => {
    expect(networks.NETWORK_KEY.source).toBe(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.source);
  });
});

describe("creating a network", () => {
  it("keeps its trimmed name, its key and its owner, and logs it under the network", async () => {
    const made = await networks.createNetwork("  Main network ", "main", owner.toString());
    expect(made).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{24}$/),
      name: "Main network",
      key: "main",
      description: "",
      cloudnetVersion: CLOUDNET_VERSION,
    });
    const doc = await NetworkModel.findById(made.id).lean();
    expect(doc).toMatchObject({ name: "Main network", key: "main" });
    expect(doc?.owner.toString()).toBe(owner.toString());
    expect(doc?.createdAt).toBeInstanceOf(Date);
    const log = await ProjectLogModel.findOne({ action: "NETWORK_CREATED" }).lean();
    expect(log?.projectKey).toBe(`_network:${made.id}`);
    expect(log?.actor.toString()).toBe(owner.toString());
    expect(log?.details).toEqual({ networkId: made.id, networkName: "Main network", networkKey: "main" });
  });

  it("refuses a duplicate key with a conflict, and logs nothing for it", async () => {
    await networks.createNetwork("One", "main", owner.toString());
    await expect(networks.createNetwork("Two", "main", owner.toString())).rejects.toThrow("A network with this key exists");
    expect(await status(networks.createNetwork("Two", "main", owner.toString()))).toBe(409);
    expect(await NetworkModel.countDocuments()).toBe(1);
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_CREATED" })).toBe(1);
  });

  it.each([
    ["an empty name", "   ", "main"],
    ["a name of 41 characters", "x".repeat(41), "main"],
    ["a name that is not a text", 5 as unknown as string, "main"],
    ["a key of one character", "Main", "m"],
    ["a key with capitals", "Main", "Main"],
    ["a key that is not a text", "Main", null as unknown as string],
  ])("refuses %s with 400", async (_what, name, key) => {
    expect(await status(networks.createNetwork(name, key, owner.toString()))).toBe(400);
    expect(await NetworkModel.countDocuments()).toBe(0);
  });

  it("takes a name of 40 characters", async () => {
    await expect(networks.createNetwork("x".repeat(40), "long", owner.toString())).resolves.toMatchObject({
      name: "x".repeat(40),
    });
  });
});

describe("the free networks", () => {
  it("are those without a pending or active node", async () => {
    const pending = await networks.createNetwork("Pending", "pending", owner.toString());
    const active = await networks.createNetwork("Active", "active", owner.toString());
    const revoked = await networks.createNetwork("Revoked", "revoked", owner.toString());
    const removed = await networks.createNetwork("Removed", "removed", owner.toString());
    const unused = await networks.createNetwork("Unused", "unused", owner.toString());
    const node = (name: string, network: string, state: string) =>
      NodeModel.create({ name, createdBy: owner, role: "cloudnet", network, state });
    await node("n1", pending.id, "pending");
    await node("n2", active.id, "active");
    await node("n3", revoked.id, "revoked");
    await node("n4", removed.id, "removed");

    const free = await networks.listFreeNetworks();
    expect(free.map((n) => n.key).sort()).toEqual(["removed", "revoked", "unused"]);
    expect(free.find((n) => n.key === "unused")).toEqual({ id: unused.id, name: unused.name, key: unused.key });
  });

  it("are sorted by name", async () => {
    await networks.createNetwork("b", "bb", owner.toString());
    await networks.createNetwork("a", "aa", owner.toString());
    expect((await networks.listFreeNetworks()).map((n) => n.name)).toEqual(["a", "b"]);
  });
});
