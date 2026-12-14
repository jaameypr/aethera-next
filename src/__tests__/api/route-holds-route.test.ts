import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// GET and DELETE /api/admin/routing/holds (issue #94): the names held for the
// projects that gave them up, and the way out, releasing one. admin.system only.

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let RouteHoldModel: typeof import("@/lib/db/models/route-hold").RouteHoldModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;

const SYSTEM = [{ name: "admin.system", allow: true }];
const NODES = [{ name: "nodes.manage", allow: true }];
const users = new Map<unknown, mongoose.Types.ObjectId>();
const HOUR = 3600_000;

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
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  RouteHoldModel = (await import("@/lib/db/models/route-hold")).RouteHoldModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  await RouteHoldModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await RouteHoldModel.deleteMany({});
  await NodeModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  globalThis.aetheraMaintenance = { loaded: true, value: null };
});

async function headersFor(permissions: { name: string; allow: boolean }[]) {
  let userId = users.get(permissions);
  if (!userId) {
    userId = new mongoose.Types.ObjectId();
    users.set(permissions, userId);
    await UserModel.collection.insertOne({
      _id: userId,
      username: `holds${users.size}`,
      email: `holds${users.size}@test.com`,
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

async function call(method: "GET" | "DELETE", permissions: { name: string; allow: boolean }[], body?: unknown) {
  const route = await import("@/app/api/admin/routing/holds/route");
  const req = new NextRequest("http://localhost/api/admin/routing/holds", {
    method,
    headers: await headersFor(permissions),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return (method === "GET" ? route.GET : route.DELETE)(req, { params: Promise.resolve({}) } as never);
}

async function seedHolds() {
  const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: new mongoose.Types.ObjectId() });
  const nodeId = node._id.toString();
  await RouteHoldModel.create([
    { host: "local", name: "lobby", projectKey: "alpha", until: new Date(Date.now() + 2 * HOUR) },
    { host: nodeId, name: "arena", projectKey: "#deleted:6b1f386bf9f500dd0b6c1bc2", until: new Date(Date.now() + HOUR) },
    { host: "local", name: "old", projectKey: "alpha", until: new Date(Date.now() - HOUR) },
  ]);
  return nodeId;
}

describe("/api/admin/routing/holds", () => {
  it("answers 403 to who may only manage nodes, and releases nothing", async () => {
    await seedHolds();
    expect((await call("GET", NODES)).status).toBe(403);
    expect((await call("DELETE", NODES, { host: "local", name: "lobby" })).status).toBe(403);
    expect(await RouteHoldModel.countDocuments({})).toBe(3);
  });

  it("lists the holds that still last, ending first first, with the node's name and no deleted project's id", async () => {
    const nodeId = await seedHolds();
    const res = await call("GET", SYSTEM);
    expect(res.status).toBe(200);
    const { holds } = (await res.json()) as { holds: Record<string, unknown>[] };
    expect(holds).toEqual([
      { host: nodeId, hostName: "berlin", name: "arena", projectKey: null, until: expect.any(String) },
      { host: "local", hostName: null, name: "lobby", projectKey: "alpha", until: expect.any(String) },
    ]);
  });

  it("releases a hold: the name is free for every project, and the nodes log says who did it", async () => {
    await seedHolds();
    const res = await call("DELETE", SYSTEM, { host: "local", name: "lobby" });
    expect(res.status).toBe(200);
    expect(await RouteHoldModel.findOne({ host: "local", name: "lobby" })).toBeNull();
    const routing = await import("@/lib/routing/server-routing.service");
    expect(await routing.isRouteNameFree("local", "lobby", undefined, "beta")).toBe(true);

    const logged = await ProjectLogModel.find({ action: "ROUTE_HOLD_RELEASED" }).lean();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ projectKey: "_nodes", details: { host: "local", hostId: "local", name: "lobby", projectKey: "alpha" } });
    expect(String(logged[0].actor)).toBe(String(users.get(SYSTEM)));
  });

  it("answers 404 for a hold that is not there or has ended, and 400 for what is no hold", async () => {
    await seedHolds();
    expect(await (await call("DELETE", SYSTEM, { host: "local", name: "nothere" })).json()).toMatchObject({ code: "ROUTE_HOLD_NOT_FOUND" });
    expect((await call("DELETE", SYSTEM, { host: "local", name: "old" })).status).toBe(404);
    for (const body of [{}, { host: "local" }, { host: { $ne: null }, name: "lobby" }, { host: "local", name: { $gt: "" } }, { host: "local", name: "lobby", x: 1 }, [], "x"]) {
      const res = await call("DELETE", SYSTEM, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await RouteHoldModel.countDocuments({})).toBe(3);
    expect(await ProjectLogModel.countDocuments({})).toBe(0);
  });
});
