import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { PERMISSION_DEFINITIONS, PERMISSION_QUICK_PRESETS } from "@/lib/permission-presets";
import { PROJECT_LOG_ACTIONS } from "@/lib/db/models/project-log";
import { ACTION_GROUPS } from "@/lib/utils/activity-groups";
import { en } from "@/lib/i18n/locales/en";
import { de } from "@/lib/i18n/locales/de";

// The records of nodes and install tokens, the permission that guards them,
// and the audit actions of adding and revoking a node.

let mongo: MongoMemoryServer;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
const someone = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await NodeModel.syncIndexes();
  await ServerModel.syncIndexes();
  await InstallTokenModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await InstallTokenModel.deleteMany({});
  await ServerModel.deleteMany({});
});

describe("a node record", () => {
  it.each(["node-1", "a", "berlin-2", "x".repeat(40)])("takes %j as a name", async (name) => {
    await expect(NodeModel.create({ name, createdBy: someone })).resolves.toBeTruthy();
  });

  it.each(["", "-a", "a-", "Node", "a_b", "a.b", "x".repeat(41), "local"])("refuses %j as a name", async (name) => {
    await expect(NodeModel.create({ name, createdBy: someone })).rejects.toThrow();
  });

  it("starts pending, with every project allowed, as a servers node", async () => {
    const node = await NodeModel.create({ name: "n1", createdBy: someone });
    expect(node.state).toBe("pending");
    expect(node.allowedProjects).toBeNull();
    expect(node.role).toBe("servers");
    expect((await NodeModel.findById(node._id).lean())?.role).toBe("servers");
  });

  it("refuses a second live node of the same name, but a revoked one leaves its name free", async () => {
    const first = await NodeModel.create({ name: "n1", createdBy: someone });
    await expect(NodeModel.create({ name: "n1", createdBy: someone })).rejects.toThrow(/duplicate/i);
    await NodeModel.updateOne({ _id: first._id }, { state: "revoked", revokedAt: new Date() });
    await expect(NodeModel.create({ name: "n1", createdBy: someone })).resolves.toBeTruthy();
  });

  it("refuses the same key on two nodes", async () => {
    const key = "A".repeat(43);
    await NodeModel.create({ name: "n1", createdBy: someone, publicKey: key });
    await expect(NodeModel.create({ name: "n2", createdBy: someone, publicKey: key })).rejects.toThrow(/duplicate/i);
  });
});

describe("a node's role", () => {
  const network = new mongoose.Types.ObjectId();

  it("cannot be changed once saved, by an update or on the document", async () => {
    const node = await NodeModel.create({ name: "n1", createdBy: someone });
    await NodeModel.updateOne({ _id: node._id }, { $set: { role: "cloudnet", network } });
    await NodeModel.findOneAndUpdate({ _id: node._id }, { role: "cloudnet" });
    const read = await NodeModel.findById(node._id).lean();
    expect(read?.role).toBe("servers");
    // Nor does a network come onto a servers node with it.
    expect(read?.network).toBeUndefined();

    const doc = (await NodeModel.findById(node._id))!;
    doc.role = "cloudnet";
    await doc.save();
    expect((await NodeModel.findById(node._id).lean())?.role).toBe("servers");
  });

  it("keeps a CloudNet node in its network", async () => {
    const node = await NodeModel.create({ name: "n1", createdBy: someone, role: "cloudnet", network });
    const other = new mongoose.Types.ObjectId();
    await NodeModel.updateOne({ _id: node._id }, { $set: { network: other } });
    await NodeModel.updateOne({ _id: node._id }, { $unset: { network: 1 } });
    expect((await NodeModel.findById(node._id).lean())?.network?.toString()).toBe(network.toString());
  });

  it("refuses a role that is not one", async () => {
    await expect(NodeModel.create({ name: "n1", createdBy: someone, role: "proxy" as "servers" })).rejects.toThrow(/role/);
  });

  it("refuses a CloudNet node without a network, and a servers node with one", async () => {
    await expect(NodeModel.create({ name: "n1", createdBy: someone, role: "cloudnet" })).rejects.toThrow(/network/);
    await expect(NodeModel.create({ name: "n2", createdBy: someone, network })).rejects.toThrow(/network/);
    const node = await NodeModel.create({ name: "n3", createdBy: someone, role: "cloudnet", network });
    expect(node.role).toBe("cloudnet");
    expect(node.network?.toString()).toBe(network.toString());
  });

  it("keeps the CloudNet version a runner says", async () => {
    const node = await NodeModel.create({ name: "n1", createdBy: someone, role: "cloudnet", network });
    await NodeModel.updateOne({ _id: node._id }, { $set: { cloudnetVersion: "4.0.0-RC17" } });
    expect((await NodeModel.findById(node._id).lean())?.cloudnetVersion).toBe("4.0.0-RC17");
  });

  it("gives a network as many nodes as it likes, each with an address of its own", async () => {
    const place = (address: string) => ({ state: "member" as const, address, outdated: false });
    const add = (name: string, net: mongoose.Types.ObjectId, address?: string) =>
      NodeModel.create({ name, createdBy: someone, role: "cloudnet", network: net, ...(address ? { cluster: place(address) } : {}) });
    await add("n1", network, "10.64.1.1");
    await add("n2", network);
    await add("n3", network);
    await expect(add("n4", network, "10.64.1.1")).rejects.toThrow(/duplicate/i);
    // A removed one keeps its address from coming back.
    await NodeModel.updateOne({ name: "n1" }, { $set: { state: "removed" } });
    await expect(add("n5", network, "10.64.1.1")).rejects.toThrow(/duplicate/i);
    await expect(add("n6", new mongoose.Types.ObjectId(), "10.64.1.1")).resolves.toBeTruthy();
    await expect(NodeModel.create({ name: "n7", createdBy: someone, role: "cloudnet", network, cluster: { state: "boss" as "member", address: "10.64.1.9", outdated: false } })).rejects.toThrow();
  });

  it("reads as missing on a record from before roles: every reader takes that as servers", async () => {
    // Production nodes have no role field, and .lean() applies no default (H4).
    const { insertedId } = await NodeModel.collection.insertOne({
      name: "old",
      state: "active",
      createdBy: someone,
      createdAt: new Date(),
      allowedProjects: null,
    });
    expect((await NodeModel.findById(insertedId).lean())?.role).toBeUndefined();
  });
});

describe("an install token record", () => {
  it("is for a servers node unless it says CloudNet, with its network", async () => {
    const node = new mongoose.Types.ObjectId();
    const fields = { node, nodeName: "n1", createdBy: someone, expiresAt: new Date(Date.now() + 60_000) };
    const servers = await InstallTokenModel.create({ ...fields, tokenHash: "a".repeat(64) });
    expect(servers.role).toBe("servers");
    expect(servers.network).toBeUndefined();
    const network = new mongoose.Types.ObjectId();
    const cloudnet = await InstallTokenModel.create({ ...fields, tokenHash: "b".repeat(64), role: "cloudnet", network });
    expect(cloudnet.role).toBe("cloudnet");
    expect(cloudnet.network?.toString()).toBe(network.toString());
    await expect(InstallTokenModel.create({ ...fields, tokenHash: "c".repeat(64), role: "proxy" as "servers" })).rejects.toThrow(/role/);
  });

  it("holds only the hash of the token", async () => {
    const paths = Object.keys(InstallTokenModel.schema.paths);
    expect(paths).toContain("tokenHash");
    expect(paths).not.toContain("token");
  });

  it("refuses two tokens with the same hash", async () => {
    const node = new mongoose.Types.ObjectId();
    const fields = { node, nodeName: "n1", createdBy: someone, expiresAt: new Date(Date.now() + 60_000) };
    await InstallTokenModel.create({ ...fields, tokenHash: "a".repeat(64) });
    await expect(InstallTokenModel.create({ ...fields, tokenHash: "a".repeat(64) })).rejects.toThrow(/duplicate/i);
  });

  it("is cleaned up some days after it expired", async () => {
    const indexes = await InstallTokenModel.collection.indexes();
    const ttl = indexes.find((i) => i.key.expiresAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(7 * 24 * 3600);
  });
});

describe("the permission and the audit actions", () => {
  it("defines nodes.manage, and gives it to the administrator preset", () => {
    expect(PERMISSION_DEFINITIONS.map((d) => d.name)).toContain("nodes.manage");
    const admin = PERMISSION_QUICK_PRESETS.find((p) => p.name === "admin")!;
    expect(admin.permissions).toContainEqual({ name: "nodes.manage", allow: true });
  });

  it("records a node added, revoked and a refused enrollment, with labels in both languages", () => {
    for (const action of [
      "NODE_ADDED",
      "NODE_REVOKED",
      "NODE_ENROLL_REFUSED",
      "NODE_PORT_OPENED",
      "NODE_PORT_CLOSED",
      "CLOUDNET_RESTARTED",
    ] as const) {
      expect(PROJECT_LOG_ACTIONS).toContain(action);
      expect(ACTION_GROUPS.find((g) => g.key === "node")?.actions).toContain(action);
      expect(en.activity.audit.actionLabels[action]).toBeTypeOf("string");
      expect(de.activity.audit.actionLabels[action]).toBeTypeOf("string");
    }
    // A network's creation is logged under the network, in its own group (#57).
    expect(ACTION_GROUPS.find((g) => g.key === "network")?.actions).toContain("NETWORK_CREATED");
    expect(en.activity.audit.actionLabels.NETWORK_CREATED).toBeTypeOf("string");
  });
});

describe("the records of hostname routing", () => {
  let n = 0;
  const server = (extra: Record<string, unknown> = {}) => {
    n += 1;
    return {
      name: `s${n}`,
      projectKey: "proj",
      identifier: `s${n}`,
      runtime: "minecraft" as const,
      image: "itzg/minecraft-server",
      tag: "latest",
      port: 25000 + n,
      memory: 1024,
      ...extra,
    };
  };

  it("refuses two servers with one routeKey, but takes many without one", async () => {
    await ServerModel.create(server({ routeKey: "local:smp", route: { name: "smp" } }));
    await expect(ServerModel.create(server({ routeKey: "local:smp", route: { name: "smp" } }))).rejects.toThrow(/E11000/);
    await expect(ServerModel.create(server())).resolves.toBeTruthy();
    await expect(ServerModel.create(server())).resolves.toBeTruthy();
    await expect(ServerModel.create(server({ routeKey: "local:other" }))).resolves.toBeTruthy();
  });

  it("keeps a route with its proxy, its reason and the add-on's mark", async () => {
    const made = await ServerModel.create(
      server({ route: { name: "smp", proxy: "fabric", why: "no-mod", modFile: "a.jar", modFor: "fabric@1.21", modVersion: "1" }, proxySetUp: "fabric" }),
    );
    const read = await ServerModel.findById(made._id).lean();
    expect(read?.route).toEqual({ name: "smp", proxy: "fabric", why: "no-mod", modFile: "a.jar", modFor: "fabric@1.21", modVersion: "1" });
    expect(read?.proxySetUp).toBe("fabric");
  });

  it("refuses one players' domain on two live nodes, and frees it when a node is revoked", async () => {
    const first = await NodeModel.create({ name: "n1", createdBy: someone, playersDomain: "mc.test" });
    await expect(NodeModel.create({ name: "n2", createdBy: someone, playersDomain: "mc.test" })).rejects.toThrow(/E11000/);
    await expect(NodeModel.create({ name: "n3", createdBy: someone })).resolves.toBeTruthy();
    await expect(NodeModel.create({ name: "n4", createdBy: someone })).resolves.toBeTruthy();
    await NodeModel.updateOne({ _id: first._id }, { state: "revoked", revokedAt: new Date() });
    await expect(NodeModel.create({ name: "n5", createdBy: someone, playersDomain: "mc.test" })).resolves.toBeTruthy();
  });
});
