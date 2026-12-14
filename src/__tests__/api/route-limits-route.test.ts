import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// GET and PATCH /api/admin/routing/limits: the quota of route names per
// project and host, and the hold of a name given up. A setting of the
// panel's: admin.system only.

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;

const SYSTEM = [{ name: "admin.system", allow: true }];
const NODES = [{ name: "nodes.manage", allow: true }];
const users = new Map<unknown, mongoose.Types.ObjectId>();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await SystemSettingsModel.deleteMany({});
  globalThis.aetheraMaintenance = { loaded: true, value: null };
});

async function headersFor(permissions: { name: string; allow: boolean }[]) {
  let userId = users.get(permissions);
  if (!userId) {
    userId = new mongoose.Types.ObjectId();
    users.set(permissions, userId);
    await UserModel.collection.insertOne({
      _id: userId,
      username: `limits${users.size}`,
      email: `limits${users.size}@test.com`,
      passwordHash: "x",
      roles: [],
      permissions,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  const { token } = await signAccessToken(userId.toString(), []);
  return { cookie: `access_token=${token}`, "content-type": "application/json" } as Record<string, string>;
}

async function call(method: "GET" | "PATCH", permissions: { name: string; allow: boolean }[], body?: unknown) {
  const route = await import("@/app/api/admin/routing/limits/route");
  const req = new NextRequest("http://localhost/api/admin/routing/limits", {
    method,
    headers: await headersFor(permissions),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return (method === "GET" ? route.GET : route.PATCH)(req, { params: Promise.resolve({}) } as never);
}

describe("/api/admin/routing/limits", () => {
  it("answers 403 to who may only manage nodes, and changes nothing", async () => {
    expect((await call("GET", NODES)).status).toBe(403);
    expect((await call("PATCH", NODES, { quota: 1 })).status).toBe(403);
    expect(await SystemSettingsModel.countDocuments({})).toBe(0);
  });

  it("GET gives the defaults, PATCH stores a change that GET then gives", async () => {
    const before = await call("GET", SYSTEM);
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ quota: 20, holdHours: 24, quotaMax: 1000, holdHoursMax: 720 });

    const saved = await call("PATCH", SYSTEM, { quota: 5, holdHours: 48 });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ quota: 5, holdHours: 48, quotaMax: 1000, holdHoursMax: 720 });
    expect(await (await call("GET", SYSTEM)).json()).toMatchObject({ quota: 5, holdHours: 48 });

    // Who changed them is in the nodes log; a save that changes nothing writes nothing.
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const logged = await ProjectLogModel.find({ action: "ROUTE_LIMITS_CHANGED" }).lean();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ projectKey: "_nodes", details: { quota: 5, holdHours: 48 } });
    expect(String(logged[0].actor)).toBe(String(users.get(SYSTEM)));
    await call("PATCH", SYSTEM, { quota: 5 });
    expect(await ProjectLogModel.countDocuments({ action: "ROUTE_LIMITS_CHANGED" })).toBe(1);
    await ProjectLogModel.deleteMany({});
  });

  it("refuses a bad value with 400 ROUTE_LIMIT_INVALID, and a body that is no JSON with 400", async () => {
    for (const body of [{ quota: -1 }, { quota: 2.5 }, { holdHours: 721 }, { quota: "5" }, {}, [1]]) {
      const res = await call("PATCH", SYSTEM, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json(), JSON.stringify(body)).toMatchObject({ code: "ROUTE_LIMIT_INVALID" });
    }
    expect((await call("PATCH", SYSTEM, "{nope")).status).toBe(400);
    expect(await SystemSettingsModel.countDocuments({})).toBe(0);
  });

  it("refuses a change while the panel is in maintenance", async () => {
    globalThis.aetheraMaintenance = { loaded: true, value: { reason: "move", since: new Date(), by: null } };
    const res = await call("PATCH", SYSTEM, { quota: 5 });
    expect(res.status).toBe(503);
    expect(await SystemSettingsModel.countDocuments({})).toBe(0);
  });
});
