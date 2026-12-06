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
const someone = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
  await NodeModel.syncIndexes();
  await InstallTokenModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await InstallTokenModel.deleteMany({});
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
