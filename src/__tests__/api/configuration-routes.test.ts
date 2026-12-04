import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// The routes behind the Configuration tab. What the services do with files is
// covered in their own tests; here: who may call them, and what goes through.
// ---------------------------------------------------------------------------

const mockReadProperties = vi.fn();
const mockWriteProperties = vi.fn();
vi.mock("@/lib/services/server-properties.service", () => ({
  readServerProperties: mockReadProperties,
  writeServerProperties: mockWriteProperties,
  applyPropertiesBeforeStart: vi.fn(),
}));

const mockListConfigFiles = vi.fn();
const mockReadConfigFile = vi.fn();
const mockWriteConfigFile = vi.fn();
vi.mock("@/lib/services/config-files.service", () => ({
  listConfigFiles: mockListConfigFiles,
  readConfigFile: mockReadConfigFile,
  writeConfigFile: mockWriteConfigFile,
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

  await UserModel.create({
    _id: ownerId,
    username: "owner",
    email: "owner@test.com",
    passwordHash: "x",
    roles: [],
  });
  await UserModel.create({
    _id: outsiderId,
    username: "outsider",
    email: "outsider@test.com",
    passwordHash: "x",
    roles: [],
  });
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
    status: "running",
    access: [],
  });

  return {
    serverId: String(server._id),
    ownerToken: (await signAccessToken(ownerId.toString(), [])).token,
    outsiderToken: (await signAccessToken(outsiderId.toString(), [])).token,
  };
}

function makeReq(
  url: string,
  token: string | null,
  init: { method?: string; body?: unknown } = {},
) {
  return new NextRequest(`http://localhost${url}`, {
    method: init.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Cookie: `access_token=${token}` } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

const ctx = (serverId: string) => ({ params: Promise.resolve({ id: serverId }) });

// ---------------------------------------------------------------------------

describe("/api/servers/[id]/properties", () => {
  const VIEW = {
    source: "file",
    entries: [{ key: "motd", value: "Hi" }],
    staged: false,
  };

  it("gives the server's properties to whoever may change its settings", async () => {
    const { serverId, ownerToken } = await seed();
    mockReadProperties.mockResolvedValue(VIEW);

    const { GET } = await import("@/app/api/servers/[id]/properties/route");
    const res = await GET(makeReq(`/api/servers/${serverId}/properties`, ownerToken), ctx(serverId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(VIEW);
    expect(mockReadProperties).toHaveBeenCalledWith(serverId);
  });

  it("saves the changed properties and says where they went", async () => {
    const { serverId, ownerToken } = await seed();
    mockWriteProperties.mockResolvedValue({ applied: "staged" });

    const { PUT } = await import("@/app/api/servers/[id]/properties/route");
    const res = await PUT(
      makeReq(`/api/servers/${serverId}/properties`, ownerToken, {
        method: "PUT",
        body: { "max-players": "50" },
      }),
      ctx(serverId),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ applied: "staged" });
    expect(mockWriteProperties).toHaveBeenCalledWith(serverId, { "max-players": "50" });
  });

  it("answers a refused change with what is wrong", async () => {
    const { serverId, ownerToken } = await seed();
    const { badRequest } = await import("@/lib/api/errors");
    mockWriteProperties.mockRejectedValue(badRequest('"server-port" is set by the panel'));

    const { PUT } = await import("@/app/api/servers/[id]/properties/route");
    const res = await PUT(
      makeReq(`/api/servers/${serverId}/properties`, ownerToken, {
        method: "PUT",
        body: { "server-port": "1" },
      }),
      ctx(serverId),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/server-port/);
  });

  it("is closed to a user without server.settings on that server", async () => {
    const { serverId, outsiderToken } = await seed();
    const { GET, PUT } = await import("@/app/api/servers/[id]/properties/route");

    const read = await GET(makeReq(`/api/servers/${serverId}/properties`, outsiderToken), ctx(serverId));
    const write = await PUT(
      makeReq(`/api/servers/${serverId}/properties`, outsiderToken, { method: "PUT", body: { motd: "x" } }),
      ctx(serverId),
    );

    expect(read.status).toBe(403);
    expect(write.status).toBe(403);
    expect(mockReadProperties).not.toHaveBeenCalled();
    expect(mockWriteProperties).not.toHaveBeenCalled();
  });

  it("is closed without a login", async () => {
    const { serverId } = await seed();
    const { GET } = await import("@/app/api/servers/[id]/properties/route");

    const res = await GET(makeReq(`/api/servers/${serverId}/properties`, null), ctx(serverId));

    expect(res.status).toBe(401);
  });
});

describe("/api/servers/[id]/config-files", () => {
  const GROUPS = [
    { kind: "mod", name: "jei", files: [{ path: "config/jei-client.toml", size: 12 }] },
  ];

  it("lists the configuration files of mods and plugins", async () => {
    const { serverId, ownerToken } = await seed();
    mockListConfigFiles.mockResolvedValue(GROUPS);

    const { GET } = await import("@/app/api/servers/[id]/config-files/route");
    const res = await GET(makeReq(`/api/servers/${serverId}/config-files`, ownerToken), ctx(serverId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(GROUPS);
    expect(mockReadConfigFile).not.toHaveBeenCalled();
  });

  it("gives the text of the file that is asked for", async () => {
    const { serverId, ownerToken } = await seed();
    mockReadConfigFile.mockResolvedValue({ content: "a = 1\n" });

    const { GET } = await import("@/app/api/servers/[id]/config-files/route");
    const res = await GET(
      makeReq(
        `/api/servers/${serverId}/config-files?path=${encodeURIComponent("config/jei-client.toml")}`,
        ownerToken,
      ),
      ctx(serverId),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: "a = 1\n" });
    expect(mockReadConfigFile).toHaveBeenCalledWith(serverId, "config/jei-client.toml");
  });

  it("saves a file and says whether a restart is needed", async () => {
    const { serverId, ownerToken } = await seed();
    mockWriteConfigFile.mockResolvedValue({ restartNeeded: true });

    const { PUT } = await import("@/app/api/servers/[id]/config-files/route");
    const res = await PUT(
      makeReq(`/api/servers/${serverId}/config-files`, ownerToken, {
        method: "PUT",
        body: { path: "config/jei-client.toml", content: "a = 2\n" },
      }),
      ctx(serverId),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ restartNeeded: true });
    expect(mockWriteConfigFile).toHaveBeenCalledWith(serverId, "config/jei-client.toml", "a = 2\n");
  });

  it("is closed to a user without server.settings on that server", async () => {
    const { serverId, outsiderToken } = await seed();
    const { GET, PUT } = await import("@/app/api/servers/[id]/config-files/route");

    const list = await GET(makeReq(`/api/servers/${serverId}/config-files`, outsiderToken), ctx(serverId));
    const read = await GET(
      makeReq(`/api/servers/${serverId}/config-files?path=bukkit.yml`, outsiderToken),
      ctx(serverId),
    );
    const write = await PUT(
      makeReq(`/api/servers/${serverId}/config-files`, outsiderToken, {
        method: "PUT",
        body: { path: "bukkit.yml", content: "x" },
      }),
      ctx(serverId),
    );

    expect([list.status, read.status, write.status]).toEqual([403, 403, 403]);
    expect(mockListConfigFiles).not.toHaveBeenCalled();
    expect(mockReadConfigFile).not.toHaveBeenCalled();
    expect(mockWriteConfigFile).not.toHaveBeenCalled();
  });

  it("answers 404 for a server that does not exist", async () => {
    const { ownerToken } = await seed();
    const missing = new mongoose.Types.ObjectId().toString();
    const { GET } = await import("@/app/api/servers/[id]/config-files/route");

    const res = await GET(makeReq(`/api/servers/${missing}/config-files`, ownerToken), ctx(missing));

    expect(res.status).toBe(404);
  });
});
