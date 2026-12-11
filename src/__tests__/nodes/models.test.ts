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

  it("starts pending, with every project allowed and no role", async () => {
    const node = await NodeModel.create({ name: "n1", createdBy: someone });
    expect(node.state).toBe("pending");
    expect(node.allowedProjects).toBeNull();
    expect((node.toObject() as unknown as Record<string, unknown>).role).toBeUndefined();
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

describe("an install token record", () => {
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
    for (const action of ["NODE_ADDED", "NODE_REVOKED", "NODE_ENROLL_REFUSED"] as const) {
      expect(PROJECT_LOG_ACTIONS).toContain(action);
      expect(ACTION_GROUPS.find((g) => g.key === "node")?.actions).toContain(action);
      expect(en.activity.audit.actionLabels[action]).toBeTypeOf("string");
      expect(de.activity.audit.actionLabels[action]).toBeTypeOf("string");
    }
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
      runtime: "minecraft",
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
