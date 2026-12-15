import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Everywhere a permission is decided for someone (the pages' guard, the API's,
// checkPermission, a backup without a server) reads them the same way:
//
// - their roles in the order of their names, whichever was created first
//   (within the roles a later entry wins, so the order decides);
// - a disabled account holds nothing, though its token still runs.

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const jar = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "access_token" && jar.token ? { value: jar.token } : undefined),
  }),
}));

const oid = () => new mongoose.Types.ObjectId().toString();
const ALLOWED = oid();
const ALLOWED_AND_DENIED = oid(); // "aa-allow", and "zz-deny", created before it
const DISABLED = oid();

const PERMISSION = "files.manage";

let mongo: MongoMemoryServer;
let guards: typeof import("@/lib/auth/guards");
let check: typeof import("@/lib/services/permission-check");
let backups: typeof import("@/lib/services/backup-access");
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let backupId: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";

  await (await import("@/lib/db/connection")).connectDB();
  guards = await import("@/lib/auth/guards");
  check = await import("@/lib/services/permission-check");
  backups = await import("@/lib/services/backup-access");
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;

  const { RoleModel } = await import("@/lib/db/models/role");
  const { UserModel } = await import("@/lib/db/models/user");
  const { BackupModel } = await import("@/lib/db/models/backup");
  await RoleModel.init();
  // Without the index on the name the database answers in the order of creation.
  await RoleModel.collection.dropIndex("name_1");
  await RoleModel.create({ name: "zz-deny", permissions: [{ name: PERMISSION, allow: false }] });
  await RoleModel.create({ name: "aa-allow", permissions: [{ name: PERMISSION, allow: true }] });

  const user = (id: string, username: string, roles: string[], enabled = true) => ({
    _id: new mongoose.Types.ObjectId(id),
    username,
    email: `${username}@test.local`,
    passwordHash: "x",
    enabled,
    roles,
    permissions: [],
  });
  await UserModel.collection.insertMany([
    user(ALLOWED, "allowed", ["aa-allow"]),
    user(ALLOWED_AND_DENIED, "allowed-and-denied", ["zz-deny", "aa-allow"]),
    user(DISABLED, "disabled", ["aa-allow"], false),
  ]);
  const backup = await BackupModel.create({
    serverId: "000000000000000000000000",
    name: "imported",
    filename: "imported.tar.gz",
    path: "/data/backup/imported.tar.gz",
    components: ["world"],
    status: "completed",
    strategy: "import",
    createdBy: oid(),
  });
  backupId = String(backup._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(() => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  jar.token = "";
});

async function as(userId: string) {
  jar.token = (await signAccessToken(userId, [])).token;
}

async function viaRoute(userId: string) {
  const { token } = await signAccessToken(userId, []);
  const handler = guards.withPermission(PERMISSION, async () => Response.json({ ok: true }));
  return handler(new NextRequest("http://localhost/api/x", { headers: { cookie: `access_token=${token}` } }), {
    params: Promise.resolve({}),
  });
}

describe("who holds a permission by one role and has it denied by another", () => {
  it("lets in who has the role that allows it alone", async () => {
    await as(ALLOWED);
    await expect(guards.requirePermission(PERMISSION)).resolves.toMatchObject({ userId: ALLOWED });
    expect((await viaRoute(ALLOWED)).status).toBe(200);
    expect(await check.checkPermission(ALLOWED, PERMISSION)).toBe(true);
    await expect(backups.assertBackupAccess(backupId, ALLOWED)).resolves.toBeDefined();
  });

  it("is refused by a page", async () => {
    await as(ALLOWED_AND_DENIED);
    await expect(guards.requirePermission(PERMISSION)).rejects.toThrow("redirect /unauthorized");
  });

  it("is refused by a route", async () => {
    expect((await viaRoute(ALLOWED_AND_DENIED)).status).toBe(403);
  });

  it("is refused by checkPermission", async () => {
    expect(await check.checkPermission(ALLOWED_AND_DENIED, PERMISSION)).toBe(false);
  });

  it("is refused a backup without a server", async () => {
    await expect(backups.assertBackupAccess(backupId, ALLOWED_AND_DENIED)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("a disabled account whose token still runs", () => {
  it("is sent to the login by a page, and the login does not send it back", async () => {
    await as(DISABLED);
    await expect(guards.requirePermission(PERMISSION)).rejects.toThrow("redirect /login");
    expect(await guards.getConfirmedSession()).toBeNull();

    await as(ALLOWED);
    expect(await guards.getConfirmedSession()).toMatchObject({ userId: ALLOWED });
  });

  it("is refused by a route, as an account that is gone is (401)", async () => {
    const res = await viaRoute(DISABLED);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(await (await viaRoute(oid())).json());
  });

  it("holds nothing", async () => {
    expect(await check.checkPermission(DISABLED, PERMISSION)).toBe(false);
    expect(await check.heldPermissions(DISABLED)).toBeNull();
  });

  it("is refused a backup without a server", async () => {
    await expect(backups.assertBackupAccess(backupId, DISABLED)).rejects.toMatchObject({ statusCode: 403 });
  });
});
