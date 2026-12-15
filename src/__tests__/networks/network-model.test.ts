import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { CLOUDNET_VERSION } from "@/lib/nodes/cloudnet-pins";

// A network's record (#57): a description, members, the CloudNet cluster id
// (a secret: never read unless asked for, never changed) and the CloudNet
// version it was made with. Its entries are logged under the network's id.

let mongo: MongoMemoryServer;
let networks: typeof import("@/lib/networks/network.service");
let networkLog: typeof import("@/lib/networks/network-log");
let audit: typeof import("@/lib/services/audit.service");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
const owner = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  networks = await import("@/lib/networks/network.service");
  networkLog = await import("@/lib/networks/network-log");
  audit = await import("@/lib/services/audit.service");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  await NetworkModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NetworkModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The status and code of what `p` rejects with; 0 when it resolves. */
async function refusal(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return { status: err.statusCode, code: err.code };
    throw err;
  }
  return { status: 0 };
}

describe("a new network", () => {
  it("keeps its trimmed description, no members, and the pinned CloudNet version", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner, " Hub ");
    expect(row).toMatchObject({ name: "Lobby net", key: "lobby", description: "Hub", cloudnetVersion: CLOUDNET_VERSION });
    const doc = await NetworkModel.findOne({ key: "lobby" }).lean();
    expect(doc?.description).toBe("Hub");
    expect(doc?.members).toEqual([]);
    expect(doc?.cloudnetVersion).toBe(CLOUDNET_VERSION);
    expect(doc?.updatedAt).toBeInstanceOf(Date);
  });

  it("has an empty description when none is given", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    expect(row.description).toBe("");
  });

  it("refuses a description over 500 characters, and makes nothing", async () => {
    expect(await refusal(networks.createNetwork("Lobby net", "lobby", owner, "x".repeat(501)))).toMatchObject({
      status: 400,
      code: "BAD_DESCRIPTION",
    });
    expect(await NetworkModel.countDocuments()).toBe(0);
  });

  it("gets a cluster id that is read only when asked for", async () => {
    await networks.createNetwork("Lobby net", "lobby", owner);
    const asked = await NetworkModel.findOne({ key: "lobby" }).select("+clusterId").lean();
    expect(asked?.clusterId).toMatch(/^[0-9a-f-]{36}$/);
    const plain = await NetworkModel.findOne({ key: "lobby" }).lean();
    expect(plain?.clusterId).toBeUndefined();
  });

  it("keeps its cluster id: an update cannot change it", async () => {
    await networks.createNetwork("Lobby net", "lobby", owner);
    const before = (await NetworkModel.findOne({ key: "lobby" }).select("+clusterId").lean())?.clusterId;
    await NetworkModel.updateOne({ key: "lobby" }, { $set: { clusterId: "00000000-0000-0000-0000-000000000000" } });
    const after = (await NetworkModel.findOne({ key: "lobby" }).select("+clusterId").lean())?.clusterId;
    expect(after).toBe(before);
  });

  it("gives two networks two cluster ids", async () => {
    await networks.createNetwork("One", "one", owner);
    await networks.createNetwork("Two", "two", owner);
    const ids = (await NetworkModel.find().select("+clusterId").lean()).map((n) => n.clusterId);
    expect(new Set(ids).size).toBe(2);
  });

  it("is logged once under the network, and not with the nodes", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    const entries = await ProjectLogModel.find({ projectKey: "_network:" + row.id, action: "NETWORK_CREATED" }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0].actor.toString()).toBe(owner);
    expect(entries[0].details).toEqual({ networkId: row.id, networkName: "Lobby net", networkKey: "lobby" });
    expect(await ProjectLogModel.countDocuments({ projectKey: "_nodes" })).toBe(0);
  });
});

describe("changing a network", () => {
  it("refuses a description over 500 characters, and keeps the name", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    expect(
      await refusal(networks.updateNetwork(row.id, owner, { name: "New", description: "x".repeat(501) })),
    ).toEqual({ status: 400, code: "BAD_DESCRIPTION" });
    expect((await NetworkModel.findById(row.id).lean())?.name).toBe("Lobby net");
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_UPDATED" })).toBe(0);
  });

  it("refuses a bad name with 400 BAD_NAME", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    for (const name of ["", "   ", "x".repeat(41), 5, null]) {
      expect(await refusal(networks.updateNetwork(row.id, owner, { name }))).toEqual({ status: 400, code: "BAD_NAME" });
    }
  });

  it("refuses a description that is not a text with 400 BAD_DESCRIPTION", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    for (const description of [5, null, ["x"]]) {
      expect(await refusal(networks.updateNetwork(row.id, owner, { description }))).toEqual({
        status: 400,
        code: "BAD_DESCRIPTION",
      });
    }
  });

  it("renames it and logs NETWORK_UPDATED with the old and the new name", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    const changed = await networks.updateNetwork(row.id, owner, { name: "New" });
    expect(changed).toMatchObject({ id: row.id, name: "New", key: "lobby" });
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_UPDATED" }).lean();
    expect(entry?.projectKey).toBe("_network:" + row.id);
    expect(entry?.details).toEqual({ networkId: row.id, networkKey: "lobby", networkName: "New", from: "Lobby net", to: "New" });
  });

  it("says a description changed without its text, and logs nothing for what stayed the same", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner, "old");
    const changed = await networks.updateNetwork(row.id, owner, { name: " Lobby net ", description: " new " });
    expect(changed.description).toBe("new");
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_UPDATED" }).lean();
    expect(entry?.details).toEqual({ networkId: row.id, networkKey: "lobby", networkName: "Lobby net", description: true });
  });

  it("writes no entry when nothing differs", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner, "Hub");
    await networks.updateNetwork(row.id, owner, { name: "Lobby net", description: "Hub" });
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_UPDATED" })).toBe(0);
  });

  it("refuses an empty change with 400 NOTHING_TO_CHANGE", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    expect(await refusal(networks.updateNetwork(row.id, owner, {}))).toEqual({ status: 400, code: "NOTHING_TO_CHANGE" });
  });

  it("answers 404 for a network that is not there", async () => {
    const missing = new mongoose.Types.ObjectId().toString();
    expect((await refusal(networks.updateNetwork(missing, owner, { name: "New" }))).status).toBe(404);
  });
});

describe("the network's log", () => {
  it("writes under _network:<id>", async () => {
    const id = new mongoose.Types.ObjectId().toString();
    await networkLog.logNetworkAction(id, "NETWORK_UPDATED", owner, { networkId: id });
    expect((await ProjectLogModel.findOne().lean())?.projectKey).toBe("_network:" + id);
  });

  it("fails when the entry cannot be written", async () => {
    vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("database down"));
    const id = new mongoose.Types.ObjectId().toString();
    await expect(networkLog.logNetworkAction(id, "NETWORK_UPDATED", owner, {})).rejects.toThrow("database down");
  });

  it("is shown in the audit log under the network's name now", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    await networks.updateNetwork(row.id, owner, { name: "New" });
    const page = await audit.getAuditLog({ page: 1, size: 10, projectKey: "_network:" + row.id });
    expect(page.entries).toHaveLength(2);
    for (const entry of page.entries) expect(entry.projectName).toBe("New");
  });
});

describe("no change without its entry", () => {
  it("makes no network when its entry cannot be written", async () => {
    vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("database down"));
    await expect(networks.createNetwork("Lobby net", "lobby", owner)).rejects.toThrow("database down");
    expect(await NetworkModel.countDocuments({})).toBe(0);
  });

  it("leaves no entry for a network whose key is taken", async () => {
    await networks.createNetwork("Lobby net", "lobby", owner);
    expect(await refusal(networks.createNetwork("Other", "lobby", owner))).toEqual({ status: 409, code: "NETWORK_KEY_TAKEN" });
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_CREATED" })).toBe(1);
    expect(await NetworkModel.countDocuments({})).toBe(1);
  });

  it("logs the network under the id it gets", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_CREATED" }).lean();
    expect(entry?.projectKey).toBe("_network:" + row.id);
    expect(entry?.details).toEqual({ networkId: row.id, networkName: "Lobby net", networkKey: "lobby" });
  });

  it("changes nothing when the update's entry cannot be written", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("database down"));
    await expect(networks.updateNetwork(row.id, owner, { name: "New" })).rejects.toThrow("database down");
    expect((await NetworkModel.findById(row.id).lean())?.name).toBe("Lobby net");
  });

  it("answers 409 NETWORK_CHANGED, and takes its entry back, when another change came first", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    const real = NetworkModel.updateOne.bind(NetworkModel);
    vi.spyOn(NetworkModel, "updateOne").mockImplementationOnce(((filter: any, update: any, options: any) =>
      (async () => {
        // Someone else renames it between the read and the write.
        await mongoose.connection.db!.collection("networks").updateOne(
          { _id: new mongoose.Types.ObjectId(row.id) },
          { $set: { name: "Theirs" } },
        );
        return real(filter, update, options);
      })()) as any);
    expect(await refusal(networks.updateNetwork(row.id, owner, { name: "Mine" }))).toEqual({
      status: 409,
      code: "NETWORK_CHANGED",
    });
    expect((await NetworkModel.findById(row.id).lean())?.name).toBe("Theirs");
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_UPDATED" })).toBe(0);
  });

  it("keeps the entry when the write fails without saying whether it happened", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    vi.spyOn(NetworkModel, "updateOne").mockRejectedValueOnce(new Error("connection reset"));
    await expect(networks.updateNetwork(row.id, owner, { name: "New" })).rejects.toThrow("connection reset");
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_UPDATED" })).toBe(1);
  });

  it("updates a network from before #57 that has no description field", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    await mongoose.connection.db!.collection("networks").updateOne(
      { _id: new mongoose.Types.ObjectId(row.id) },
      { $unset: { description: "" } },
    );
    const changed = await networks.updateNetwork(row.id, owner, { name: "New" });
    expect(changed).toMatchObject({ name: "New", description: "" });
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_UPDATED" })).toBe(1);
  });
});

describe("ids in upper-case hex", () => {
  it("keep the owner's canonical id", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner.toUpperCase());
    expect((await NetworkModel.findById(row.id).lean())?.owner.toString()).toBe(owner);
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_CREATED" }).lean();
    expect(entry?.actor.toString()).toBe(owner);
  });

  it("name the same network in an update, logged under its canonical id", async () => {
    const row = await networks.createNetwork("Lobby net", "lobby", owner);
    await networks.updateNetwork(row.id.toUpperCase(), owner, { name: "New" });
    const entry = await ProjectLogModel.findOne({ action: "NETWORK_UPDATED" }).lean();
    expect(entry?.projectKey).toBe("_network:" + row.id);
    expect((entry?.details as { networkId?: string }).networkId).toBe(row.id);
  });

  it("are refused as an owner when they are not 24 hex digits", async () => {
    expect(await refusal(networks.createNetwork("Lobby net", "lobby", "abcdefghijkl"))).toEqual({ status: 400, code: undefined });
    expect(await NetworkModel.countDocuments({})).toBe(0);
  });
});
