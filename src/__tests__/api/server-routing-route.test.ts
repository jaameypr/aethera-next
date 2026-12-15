import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// PUT /api/servers/<id>/routing needs server.settings on that server.

const mockSetServerRouting = vi.fn();
vi.mock("@/lib/routing/server-routing.service", () => ({
  setServerRouting: mockSetServerRouting,
}));

let UserModel: typeof import("@/lib/db/models/user").UserModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let mongo: MongoMemoryServer;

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
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await UserModel.deleteMany({});
  await ProjectModel.deleteMany({});
  await ServerModel.deleteMany({});
  vi.clearAllMocks();
});

async function seed() {
  const ownerId = new mongoose.Types.ObjectId();
  const outsiderId = new mongoose.Types.ObjectId();
  for (const [id, name] of [[ownerId, "owner"], [outsiderId, "outsider"]] as const) {
    await UserModel.create({ _id: id, username: name, email: `${name}@test.com`, passwordHash: "x", roles: [] });
  }
  await ProjectModel.create({ name: "Proj", key: "proj", owner: ownerId, members: [] });
  const server = await ServerModel.create({
    name: "MC",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    access: [],
  });
  return {
    serverId: String(server._id),
    owner: (await signAccessToken(ownerId.toString(), [])).token,
    outsider: (await signAccessToken(outsiderId.toString(), [])).token,
  };
}

async function put(serverId: string, token: string | null, body: unknown) {
  const { PUT } = await import("@/app/api/servers/[id]/routing/route");
  return PUT(
    new NextRequest(`http://localhost/api/servers/${serverId}/routing`, {
      method: "PUT",
      headers: token ? { cookie: `access_token=${token}` } : {},
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: serverId }) } as never,
  );
}

describe("PUT /api/servers/[id]/routing", () => {
  it("is closed to a user without server.settings (403) and to no one (401)", async () => {
    const { serverId, outsider } = await seed();
    expect((await put(serverId, outsider, { mode: "routed", name: "x" })).status).toBe(403);
    expect((await put(serverId, null, { mode: "routed", name: "x" })).status).toBe(401);
    expect(mockSetServerRouting).not.toHaveBeenCalled();
  });

  it("passes the body to the service for the owner and answers its result", async () => {
    const { serverId, owner } = await seed();
    mockSetServerRouting.mockResolvedValue({ route: { name: "x" }, port: 25565, address: "x.mc.example.com" });
    const res = await put(serverId, owner, { mode: "routed", name: "x" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ route: { name: "x" }, port: 25565, address: "x.mc.example.com" });
    expect(mockSetServerRouting).toHaveBeenCalledWith(serverId, { mode: "routed", name: "x" }, expect.any(String));
  });

  it("answers the quota with its limit and a held name with until when (409, #94)", async () => {
    const { serverId, owner } = await seed();
    const { RouteQuotaError, RouteNameHeldError } = await import("@/lib/api/errors");
    mockSetServerRouting.mockRejectedValueOnce(new RouteQuotaError(20));
    const quota = await put(serverId, owner, { mode: "routed", name: "x" });
    expect(quota.status).toBe(409);
    expect(await quota.json()).toMatchObject({ code: "ROUTE_QUOTA", limit: 20, held: 0, holds: true });
    // With a hold time of 0 no name is held at all (#116 review round 2, M2).
    mockSetServerRouting.mockRejectedValueOnce(new RouteQuotaError(20, 0, false, false));
    expect(await (await put(serverId, owner, { mode: "routed", name: "x" })).json()).toMatchObject({
      code: "ROUTE_QUOTA",
      held: 0,
      holds: false,
    });
    // A rename at the quota says so, with how many held names count (#94 B-M1).
    mockSetServerRouting.mockRejectedValueOnce(new RouteQuotaError(20, 3, true));
    expect(await (await put(serverId, owner, { mode: "routed", name: "x" })).json()).toMatchObject({
      code: "ROUTE_QUOTA",
      limit: 20,
      held: 3,
      rename: true,
    });
    mockSetServerRouting.mockRejectedValueOnce(new RouteNameHeldError(new Date("2026-12-15T12:00:00Z")));
    const held = await put(serverId, owner, { mode: "routed", name: "x" });
    expect(held.status).toBe(409);
    expect(await held.json()).toMatchObject({ code: "ROUTE_NAME_HELD", until: "2026-12-15T12:00:00.000Z" });
  });

  it("answers 404 for a server that is not there", async () => {
    const { owner } = await seed();
    expect((await put(new mongoose.Types.ObjectId().toString(), owner, {})).status).toBe(404);
  });
});
