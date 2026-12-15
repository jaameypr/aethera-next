import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Who manages users or roles hands out no more than they hold. admin.users and
// admin.roles are not "*": the "Administrator" preset is admin access without
// superadmin. So, for the admin actions and the API routes alike:
//
// - a user's new roles and permissions, and a role's permissions, are ones the
//   caller holds (a wildcard only without a denial under it);
// - a user (or role) that holds something the caller does not is not the
//   caller's to change, disable, delete or reset the password of.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/services/smtp-module.service", () => ({
  sendPasswordResetMail: vi.fn(async () => ({ sent: false })),
}));

const jar = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "access_token" && jar.token ? { value: jar.token } : undefined),
  }),
}));

const oid = () => new mongoose.Types.ObjectId().toString();

const SUPER = oid();
const OTHER_SUPER = oid();
const ADMINISTRATOR = oid(); // the "Administrator" preset, through a role
const USER_MANAGER = oid(); // admin.users alone
const ROLE_MANAGER = oid(); // admin.roles and project.read
const DENIED_SUPER = oid(); // "*", but admin.system denied
const PLAIN = oid(); // the "Standard User" preset, through a role

const ADMIN_PRESET = [
  "admin.users",
  "admin.roles",
  "admin.mail",
  "admin.system",
  "system.update",
  "nodes.manage",
  "project.*",
  "files.upload",
  "files.manage",
  "module.*",
].map((name) => ({ name, allow: true }));
const USER_PRESET = ["project.read", "project.update", "files.upload"].map((name) => ({ name, allow: true }));

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RoleModel: typeof import("@/lib/db/models/role").RoleModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let admin: typeof import("@/app/(app)/actions/admin");
const roleIds: Record<string, string> = {};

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
  RoleModel = (await import("@/lib/db/models/role")).RoleModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  admin = await import("@/app/(app)/actions/admin");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const user = (id: string, username: string, extra: Record<string, unknown> = {}) => ({
  _id: new mongoose.Types.ObjectId(id),
  username,
  email: `${username}@test.local`,
  passwordHash: "unchanged-hash",
  enabled: true,
  roles: [],
  permissions: [],
  ...extra,
});

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  jar.token = "";
  await UserModel.deleteMany({});
  await RoleModel.deleteMany({});
  const roles = await RoleModel.create([
    { name: "superadmin", permissions: [{ name: "*", allow: true }] },
    { name: "spare-super", permissions: [{ name: "*", allow: true }] },
    { name: "administrator", permissions: ADMIN_PRESET },
    { name: "user", permissions: USER_PRESET },
  ]);
  for (const role of roles) roleIds[role.name] = role._id.toString();
  await UserModel.collection.insertMany([
    user(SUPER, "super", { roles: ["superadmin"] }),
    user(OTHER_SUPER, "other-super", { roles: ["superadmin"] }),
    user(ADMINISTRATOR, "administrator", { roles: ["administrator"] }),
    user(USER_MANAGER, "user-manager", { permissions: [{ name: "admin.users", allow: true }] }),
    user(ROLE_MANAGER, "role-manager", {
      permissions: [
        { name: "admin.roles", allow: true },
        { name: "project.read", allow: true },
      ],
    }),
    user(DENIED_SUPER, "denied-super", {
      permissions: [
        { name: "*", allow: true },
        { name: "admin.system", allow: false },
      ],
    }),
    user(PLAIN, "plain", { roles: ["user"] }),
  ]);
});

async function as(userId: string) {
  jar.token = (await signAccessToken(userId, [])).token;
}

async function dbState() {
  const [users, roles] = await Promise.all([
    UserModel.collection.find({}, { projection: { updatedAt: 0 } }).sort({ username: 1 }).toArray(),
    RoleModel.collection.find({}, { projection: { updatedAt: 0 } }).sort({ name: 1 }).toArray(),
  ]);
  return JSON.parse(JSON.stringify({ users, roles }));
}

async function expectRefused(call: () => Promise<unknown>) {
  const before = await dbState();
  await expect(call()).rejects.toThrow();
  expect(await dbState()).toEqual(before);
}

const doc = (id: string) => UserModel.findById(id).lean();

describe("the user actions", () => {
  it.each([
    ["an administrator, making themselves superadmin by a role", ADMINISTRATOR, () => admin.updateUserAction(ADMINISTRATOR, { roles: ["administrator", "superadmin"] })],
    ["an administrator, giving someone \"*\"", ADMINISTRATOR, () => admin.updateUserAction(PLAIN, { permissions: [{ name: "*", allow: true }] })],
    ["an administrator, changing a superadmin", ADMINISTRATOR, () => admin.updateUserAction(OTHER_SUPER, { roles: [] })],
    ["an administrator, disabling a superadmin", ADMINISTRATOR, () => admin.disableUserAction(SUPER)],
    ["an administrator, deleting a superadmin", ADMINISTRATOR, () => admin.deleteUserAction(SUPER)],
    ["an administrator, resetting a superadmin's password", ADMINISTRATOR, () => admin.resetUserPasswordAction(SUPER)],
    ["an administrator, creating a superadmin", ADMINISTRATOR, () => admin.createUserAction({ username: "new-super", password: "password123", roles: ["superadmin"] })],
    ["who holds admin.users alone, creating someone with admin.roles", USER_MANAGER, () => admin.createUserAction({ username: "new-roles", password: "password123", permissions: [{ name: "admin.roles", allow: true }] })],
    ["who holds admin.users alone, giving themselves project.*", USER_MANAGER, () => admin.updateUserAction(USER_MANAGER, { permissions: [{ name: "admin.users", allow: true }, { name: "project.*", allow: true }] })],
    ["who holds \"*\" with admin.system denied, giving someone \"*\"", DENIED_SUPER, () => admin.updateUserAction(PLAIN, { permissions: [{ name: "*", allow: true }] })],
  ])("refuses %s", async (_who, actor, call) => {
    await as(actor);
    await expectRefused(call);
  });

  it("lets an administrator create and change users with what they hold", async () => {
    await as(ADMINISTRATOR);

    const { user: created } = await admin.createUserAction({ username: "fresh", password: "password123", roles: ["user"] });
    expect(created.roles).toEqual(["user"]);

    await admin.updateUserAction(PLAIN, { email: "plain@new.local", roles: ["user"], permissions: [{ name: "files.manage", allow: true }] });
    expect((await doc(PLAIN))?.email).toBe("plain@new.local");

    const { tempPassword } = await admin.resetUserPasswordAction(PLAIN);
    expect(tempPassword).toBeTruthy();

    await admin.disableUserAction(PLAIN);
    expect((await doc(PLAIN))?.enabled).toBe(false);
  });

  it("lets an administrator take away what they hold from someone, also a deny", async () => {
    await as(ADMINISTRATOR);

    await admin.updateUserAction(PLAIN, { roles: [], permissions: [{ name: "admin.users", allow: false }] });
    expect((await doc(PLAIN))?.roles).toEqual([]);
  });

  it("lets a superadmin make an administrator superadmin, and reset another's password", async () => {
    await as(SUPER);

    await admin.updateUserAction(ADMINISTRATOR, { roles: ["superadmin"] });
    expect((await doc(ADMINISTRATOR))?.roles).toEqual(["superadmin"]);

    await admin.resetUserPasswordAction(OTHER_SUPER);
    expect((await doc(OTHER_SUPER))?.passwordHash).not.toBe("unchanged-hash");
  });
});

describe("the role actions", () => {
  it.each([
    ["an administrator, creating a role with \"*\"", ADMINISTRATOR, () => admin.createRoleAction({ name: "mine", permissions: [{ name: "*", allow: true }] })],
    ["an administrator, adding \"*\" to a role", ADMINISTRATOR, () => admin.updateRoleAction(roleIds.user, { permissions: [...USER_PRESET, { name: "*", allow: true }] })],
    ["an administrator, emptying the superadmin role", ADMINISTRATOR, () => admin.updateRoleAction(roleIds.superadmin, { permissions: [] })],
    ["an administrator, renaming the superadmin role", ADMINISTRATOR, () => admin.updateRoleAction(roleIds.superadmin, { name: "gone" })],
    ["an administrator, deleting a role with \"*\"", ADMINISTRATOR, () => admin.deleteRoleAction(roleIds["spare-super"])],
    ["who holds admin.roles and project.read, adding admin.users to a role", ROLE_MANAGER, () => admin.updateRoleAction(roleIds.user, { permissions: [{ name: "admin.users", allow: true }] })],
  ])("refuses %s", async (_who, actor, call) => {
    await as(actor);
    await expectRefused(call);
  });

  it("lets an administrator create and change roles with what they hold", async () => {
    await as(ADMINISTRATOR);

    const created = await admin.createRoleAction({ name: "readers", permissions: [{ name: "project.read", allow: true }] });
    expect(created.name).toBe("readers");

    await admin.updateRoleAction(roleIds.user, { permissions: [...USER_PRESET, { name: "files.manage", allow: true }] });
    expect((await RoleModel.findById(roleIds.user).lean())?.permissions).toHaveLength(4);
  });

  it("lets a superadmin delete a role with \"*\"", async () => {
    await as(SUPER);

    await admin.deleteRoleAction(roleIds["spare-super"]);
    expect(await RoleModel.exists({ name: "spare-super" })).toBeNull();
  });
});

describe("the API routes keep the same rules", () => {
  async function request(actor: string, method: string, path: string, body?: unknown) {
    const { token } = await signAccessToken(actor, []);
    return new NextRequest(`http://localhost${path}`, {
      method,
      headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const ctx = (p: Record<string, string>) => ({ params: Promise.resolve(p) });

  it.each([
    [
      "PATCH /api/users/[userId]: an administrator making themselves superadmin",
      async () => (await import("@/app/api/users/[userId]/route")).PATCH(
        await request(ADMINISTRATOR, "PATCH", `/api/users/${ADMINISTRATOR}`, { roles: ["superadmin"] }),
        ctx({ userId: ADMINISTRATOR }),
      ),
    ],
    [
      "DELETE /api/users/[userId]: an administrator deleting a superadmin",
      async () => (await import("@/app/api/users/[userId]/route")).DELETE(
        await request(ADMINISTRATOR, "DELETE", `/api/users/${SUPER}`),
        ctx({ userId: SUPER }),
      ),
    ],
    [
      "POST /api/users: an administrator creating a superadmin",
      async () => (await import("@/app/api/users/route")).POST(
        await request(ADMINISTRATOR, "POST", "/api/users", { username: "new-super", password: "password123", roles: ["superadmin"] }),
        ctx({}),
      ),
    ],
    [
      "POST /api/users/[userId]/reset-password: an administrator resetting a superadmin's password",
      async () => (await import("@/app/api/users/[userId]/reset-password/route")).POST(
        await request(ADMINISTRATOR, "POST", `/api/users/${SUPER}/reset-password`),
        ctx({ userId: SUPER }),
      ),
    ],
    [
      "POST /api/users/[userId]/toggle: an administrator disabling a superadmin",
      async () => (await import("@/app/api/users/[userId]/toggle/route")).POST(
        await request(ADMINISTRATOR, "POST", `/api/users/${SUPER}/toggle`, { enabled: false }),
        ctx({ userId: SUPER }),
      ),
    ],
    [
      "POST /api/roles: an administrator creating a role with \"*\"",
      async () => (await import("@/app/api/roles/route")).POST(
        await request(ADMINISTRATOR, "POST", "/api/roles", { name: "mine", permissions: [{ name: "*", allow: true }] }),
        ctx({}),
      ),
    ],
    [
      "PATCH /api/roles/[roleId]: an administrator emptying the superadmin role",
      async () => (await import("@/app/api/roles/[roleId]/route")).PATCH(
        await request(ADMINISTRATOR, "PATCH", `/api/roles/${roleIds.superadmin}`, { permissions: [] }),
        ctx({ roleId: roleIds.superadmin }),
      ),
    ],
    [
      "DELETE /api/roles/[roleId]: an administrator deleting a role with \"*\"",
      async () => (await import("@/app/api/roles/[roleId]/route")).DELETE(
        await request(ADMINISTRATOR, "DELETE", `/api/roles/${roleIds["spare-super"]}`),
        ctx({ roleId: roleIds["spare-super"] }),
      ),
    ],
  ])("%s: 403, and nothing changes", async (_what, call) => {
    const before = await dbState();
    expect((await call()).status).toBe(403);
    expect(await dbState()).toEqual(before);
  });

  it("PATCH /api/users/[userId]: an administrator changing a standard user still works", async () => {
    const { PATCH } = await import("@/app/api/users/[userId]/route");
    const res = await PATCH(
      await request(ADMINISTRATOR, "PATCH", `/api/users/${PLAIN}`, { email: "plain@api.local", roles: ["user"] }),
      ctx({ userId: PLAIN }),
    );
    expect(res.status).toBe(200);
    expect((await doc(PLAIN))?.email).toBe("plain@api.local");
  });
});
