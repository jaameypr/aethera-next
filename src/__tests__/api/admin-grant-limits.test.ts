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
//
// What a change gives is read the way the permissions are checked: their own
// entries over their roles', allows and denials, wildcards, limits. A denial
// (or a role with one) taken away, a limit raised, a role changed under its
// holders: each gives something, and the caller holds it in full, also on
// their own account. A grant of one object (server.read:<id>) is no rank.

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
const CAPPED = oid(); // the "Administrator" preset, with admin.system denied by a role
const LIMIT_MANAGER = oid(); // admin.users, and project.create up to 2 projects
const LIMITED_USER = oid(); // project.create up to 1 project
const STARRED = oid(); // admin.users and project.*, with "*" denied
const CREATOR_USER = oid(); // the "Standard User" preset, and the grants of what they created
const DANGLING = oid(); // superadmin, and a role "ghost" that does not exist (yet)
const SERVER_GRANT = "server.read:65f0c0ffee0000000000abcd";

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
    { name: "no-system", permissions: [{ name: "admin.system", allow: false }] },
    { name: "shared", permissions: [{ name: "project.read", allow: true }] },
  ]);
  for (const role of roles) roleIds[role.name] = role._id.toString();
  await UserModel.collection.insertMany([
    user(SUPER, "super", { roles: ["superadmin"] }),
    user(OTHER_SUPER, "other-super", { roles: ["superadmin", "shared"] }),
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
    user(CAPPED, "capped", { roles: ["administrator", "no-system"] }),
    user(LIMIT_MANAGER, "limit-manager", {
      permissions: [
        { name: "admin.users", allow: true },
        { name: "project.create", allow: true, value: 2 },
      ],
    }),
    user(LIMITED_USER, "limited-user", { permissions: [{ name: "project.create", allow: true, value: 1 }] }),
    user(STARRED, "starred", {
      permissions: [
        { name: "admin.users", allow: true },
        { name: "project.*", allow: true },
        { name: "*", allow: false },
      ],
    }),
    user(CREATOR_USER, "creator-user", {
      roles: ["user"],
      permissions: [
        { name: SERVER_GRANT, allow: true },
        { name: "server.write:65f0c0ffee0000000000abcd", allow: true },
        { name: "project.read:mine", allow: true },
        { name: "project.write:mine", allow: true },
      ],
    }),
    user(DANGLING, "dangling", { roles: ["superadmin", "ghost"] }),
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

/**
 * The action is refused, and nothing changed: it throws, or answers with a
 * refusal (with `refusal`, that one: the code its page says in its words).
 */
async function expectRefused(call: () => Promise<unknown>, refusal?: string) {
  const before = await dbState();
  const outcome = await call().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if ("value" in outcome) expect(outcome.value).toMatchObject({ refusal: refusal ?? expect.any(String) });
  else expect(refusal, `threw ${String(outcome.error)}`).toBeUndefined();
  expect(await dbState()).toEqual(before);
}

/** An action's result that is no refusal. */
function done<T>(value: T): Exclude<T, { refusal: string }> {
  if (value && typeof value === "object") expect(value).not.toHaveProperty("refusal");
  return value as Exclude<T, { refusal: string }>;
}

/**
 * Lets `change` land between an action's check and its write: the first call
 * of one of `methods` on `model` runs it just before the database is asked,
 * as a request at the same time would. A query stays a query (`.lean()` and
 * the like still chain); `create` runs it before it saves.
 */
function meanwhile(model: object, methods: string[], change: () => Promise<unknown>) {
  const state = { ran: false };
  const restores = methods.map((method) => delayed(model, method, change, state));
  return () => restores.forEach((restore) => restore());
}

function delayed(model: object, method: string, change: () => Promise<unknown>, state: { ran: boolean }) {
  const target = model as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method].bind(model);
  const spy = vi.spyOn(target, method).mockImplementation((...args: unknown[]) => {
    if (state.ran) return original(...args);
    state.ran = true;
    if (method === "create") return change().then(() => original(...args));
    const query = original(...args) as { exec: (...a: unknown[]) => Promise<unknown> };
    const exec = query.exec.bind(query);
    query.exec = async (...a: unknown[]) => {
      await change();
      return exec(...a);
    };
    return query;
  });
  return () => spy.mockRestore();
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

    const { user: created } = done(await admin.createUserAction({ username: "fresh", password: "password123", roles: ["user"] }));
    expect(created.roles).toEqual(["user"]);

    await admin.updateUserAction(PLAIN, { email: "plain@new.local", roles: ["user"], permissions: [{ name: "files.manage", allow: true }] });
    expect((await doc(PLAIN))?.email).toBe("plain@new.local");

    const { tempPassword } = done(await admin.resetUserPasswordAction(PLAIN));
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

    const created = done(await admin.createRoleAction({ name: "readers", permissions: [{ name: "project.read", allow: true }] }));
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

describe("what a change gives, read as the permissions are checked", () => {
  it.each([
    [
      "who holds \"*\" with admin.system denied, lifting their own denial",
      DENIED_SUPER,
      () => admin.updateUserAction(DENIED_SUPER, { permissions: [{ name: "*", allow: true }] }),
      "GRANT_NOT_HELD",
    ],
    [
      "an administrator with admin.system denied by a role, taking that role off themselves",
      CAPPED,
      () => admin.updateUserAction(CAPPED, { roles: ["administrator"] }),
      "GRANT_NOT_HELD",
    ],
    [
      "an administrator with admin.system denied by a role, emptying that role",
      CAPPED,
      () => admin.updateRoleAction(roleIds["no-system"], { permissions: [] }),
      "GRANT_NOT_HELD",
    ],
    [
      "who may hand out 2 projects, raising someone's limit to 10",
      LIMIT_MANAGER,
      () => admin.updateUserAction(LIMITED_USER, { permissions: [{ name: "project.create", allow: true, value: 10 }] }),
      "GRANT_NOT_HELD",
    ],
    [
      "who may hand out 2 projects, lifting someone's limit",
      LIMIT_MANAGER,
      () => admin.updateUserAction(LIMITED_USER, { permissions: [{ name: "project.create", allow: true }] }),
      "GRANT_NOT_HELD",
    ],
    [
      "who holds project.* with \"*\" denied, creating someone with project.*",
      STARRED,
      () => admin.createUserAction({ username: "starlet", password: "password123", permissions: [{ name: "project.*", allow: true }] }),
      "GRANT_NOT_HELD",
    ],
    [
      "an administrator, handing out the grant of a server they did not create",
      ADMINISTRATOR,
      () => admin.updateUserAction(PLAIN, { permissions: [{ name: SERVER_GRANT, allow: true }] }),
      "GRANT_NOT_HELD",
    ],
  ])("refuses %s", async (_who, actor, call, refusal) => {
    await as(actor);
    await expectRefused(call, refusal);
  });

  it("lets who may hand out 2 projects give someone 2", async () => {
    await as(LIMIT_MANAGER);
    done(await admin.updateUserAction(LIMITED_USER, { permissions: [{ name: "project.create", allow: true, value: 2 }] }));
    expect((await doc(LIMITED_USER))?.permissions).toEqual([{ name: "project.create", allow: true, value: 2 }]);
  });

  it("lets who holds \"*\" with a denial take away more of their own", async () => {
    await as(DENIED_SUPER);
    done(
      await admin.updateUserAction(DENIED_SUPER, {
        permissions: [
          { name: "*", allow: true },
          { name: "admin.system", allow: false },
          { name: "admin.mail", allow: false },
        ],
      }),
    );
    expect((await doc(DENIED_SUPER))?.permissions).toHaveLength(3);
  });
});

describe("a role is changed for all who hold it", () => {
  it.each([
    [
      "an administrator, denying \"*\" in a role a superadmin holds",
      ADMINISTRATOR,
      () => admin.updateRoleAction(roleIds.shared, { permissions: [{ name: "project.read", allow: true }, { name: "*", allow: false }] }),
      "HOLDS_MORE",
    ],
    [
      "an administrator, adding to a role a superadmin holds",
      ADMINISTRATOR,
      () => admin.updateRoleAction(roleIds.shared, { permissions: [{ name: "project.read", allow: true }, { name: "files.manage", allow: true }] }),
      "HOLDS_MORE",
    ],
    [
      "an administrator, creating a role a superadmin already names",
      ADMINISTRATOR,
      () => admin.createRoleAction({ name: "ghost", permissions: [{ name: "project.read", allow: true }] }),
      "HOLDS_MORE",
    ],
    [
      "a superadmin, renaming a role users hold",
      SUPER,
      () => admin.updateRoleAction(roleIds["no-system"], { name: "gone" }),
      "ROLE_IN_USE",
    ],
  ])("refuses %s", async (_who, actor, call, refusal) => {
    await as(actor);
    await expectRefused(call, refusal);
  });

  it("lets a superadmin rename a role no one holds", async () => {
    await as(SUPER);
    done(await admin.updateRoleAction(roleIds["spare-super"], { name: "Renamed" }));
    expect(await RoleModel.exists({ name: "renamed" })).not.toBeNull();
  });
});

describe("only roles that exist are given", () => {
  it("refuses an administrator giving a role that does not exist", async () => {
    await as(ADMINISTRATOR);
    await expectRefused(() => admin.updateUserAction(PLAIN, { roles: ["user", "root"] }), "UNKNOWN_ROLE");
  });

  it("lets a role that no longer exists stay where it is", async () => {
    await as(SUPER);
    done(await admin.updateUserAction(DANGLING, { email: "dangling@new.local" }));
    expect((await doc(DANGLING))?.roles).toEqual(["superadmin", "ghost"]);
  });
});

describe("one's own account", () => {
  it.each([
    ["disabling it", ADMINISTRATOR, () => admin.disableUserAction(ADMINISTRATOR)],
    ["disabling it, by an id in capitals", DENIED_SUPER, () => admin.disableUserAction(DENIED_SUPER.toUpperCase())],
    ["disabling it by a change", SUPER, () => admin.updateUserAction(SUPER, { enabled: false })],
  ])("refuses %s", async (_what, actor, call) => {
    await as(actor);
    await expectRefused(call, "OWN_ACCOUNT");
  });
});

describe("the grants of what someone created are no rank", () => {
  it("lets an administrator change and disable who created a server and a project", async () => {
    await as(ADMINISTRATOR);
    done(await admin.updateUserAction(CREATOR_USER, { email: "creator@new.local" }));
    expect((await doc(CREATOR_USER))?.email).toBe("creator@new.local");

    done(await admin.disableUserAction(CREATOR_USER));
    expect((await doc(CREATOR_USER))?.enabled).toBe(false);
  });
});

describe("what the admin pages offer", () => {
  const offer = async (actor: string) => {
    const { adminOffer } = await import("@/lib/services/grant-limits");
    const { selfId, users, givableRoles, roles } = await adminOffer(actor);
    const named = Object.fromEntries(Object.entries(roleIds).map(([name, id]) => [id, name]));
    return { selfId, users: new Set(users), givableRoles: givableRoles.sort(), roles: roles.map((id) => named[id]).sort() };
  };

  it("is, to an administrator, who and what they hold no less than", async () => {
    const { selfId, users, givableRoles, roles } = await offer(ADMINISTRATOR);

    expect(selfId).toBe(ADMINISTRATOR);
    expect(users).toEqual(
      new Set([ADMINISTRATOR, USER_MANAGER, ROLE_MANAGER, PLAIN, CAPPED, LIMIT_MANAGER, LIMITED_USER, STARRED, CREATOR_USER]),
    );
    expect(givableRoles).toEqual(["administrator", "no-system", "shared", "user"]);
    // "shared" is theirs to give, not to change: a superadmin holds it.
    expect(roles).toEqual(["administrator", "no-system", "user"]);
  });

  it("is everyone and every role to a superadmin", async () => {
    const { users, givableRoles, roles } = await offer(SUPER);

    expect(users.size).toBe(await UserModel.countDocuments());
    expect(givableRoles).toEqual(Object.keys(roleIds).sort());
    expect(roles).toEqual(Object.keys(roleIds).sort());
  });
});

describe("a change goes through only to what was checked", () => {
  it("refuses disabling someone made superadmin between the check and the write", async () => {
    await as(ADMINISTRATOR);
    const restore = meanwhile(UserModel, ["updateOne", "findOneAndUpdate"], () =>
      UserModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(PLAIN) },
        { $set: { roles: ["superadmin"], updatedAt: new Date() } },
      ),
    );
    try {
      expect(await admin.disableUserAction(PLAIN)).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await doc(PLAIN)).toMatchObject({ enabled: true, roles: ["superadmin"] });
  });

  it("refuses changing a role changed between the check and the write", async () => {
    await as(ADMINISTRATOR);
    const restore = meanwhile(RoleModel, ["findOneAndUpdate"], () =>
      RoleModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(roleIds.user) },
        { $set: { permissions: [{ name: "*", allow: true }], updatedAt: new Date() } },
      ),
    );
    try {
      expect(
        await admin.updateRoleAction(roleIds.user, { permissions: [...USER_PRESET, { name: "files.manage", allow: true }] }),
      ).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect((await RoleModel.findById(roleIds.user).lean())?.permissions).toEqual([{ name: "*", allow: true }]);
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

  it.each([
    [
      "PATCH /api/users/[userId]: lifting one's own denial",
      403,
      "GRANT_NOT_HELD",
      async () => (await import("@/app/api/users/[userId]/route")).PATCH(
        await request(DENIED_SUPER, "PATCH", `/api/users/${DENIED_SUPER}`, { permissions: [{ name: "*", allow: true }] }),
        ctx({ userId: DENIED_SUPER }),
      ),
    ],
    [
      "POST /api/users/[userId]/toggle: disabling one's own account",
      403,
      "OWN_ACCOUNT",
      async () => (await import("@/app/api/users/[userId]/toggle/route")).POST(
        await request(ADMINISTRATOR, "POST", `/api/users/${ADMINISTRATOR}/toggle`, { enabled: false }),
        ctx({ userId: ADMINISTRATOR }),
      ),
    ],
    [
      "PATCH /api/roles/[roleId]: renaming a role users hold",
      409,
      "ROLE_IN_USE",
      async () => (await import("@/app/api/roles/[roleId]/route")).PATCH(
        await request(SUPER, "PATCH", `/api/roles/${roleIds["no-system"]}`, { name: "gone" }),
        ctx({ roleId: roleIds["no-system"] }),
      ),
    ],
  ])("%s: %i with its code, and nothing changes", async (_what, status, code, call) => {
    const before = await dbState();
    const res = await call();
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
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

/** A request to a user's or a role's API route, as `actor`. */
async function patch(actor: string, kind: "users" | "roles", id: string, body: unknown) {
  const { token } = await signAccessToken(actor, []);
  const req = new NextRequest(`http://localhost/api/${kind}/${id}`, {
    method: "PATCH",
    headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (kind === "users") {
    return (await import("@/app/api/users/[userId]/route")).PATCH(req, { params: Promise.resolve({ userId: id }) });
  }
  return (await import("@/app/api/roles/[roleId]/route")).PATCH(req, { params: Promise.resolve({ roleId: id }) });
}

const allow = (name: string, value?: unknown) =>
  ({ name, allow: true, ...(value === undefined ? {} : { value }) }) as { name: string; allow: boolean; value?: number };
const deny = (name: string) => ({ name, allow: false });
const NUL = "\u0000";

describe("a name that is none hides nothing a wildcard gives", () => {
  it.each([
    ['who holds admin.users alone, giving themselves "*"', USER_MANAGER, () => admin.updateUserAction(USER_MANAGER, { permissions: [allow("*"), deny(NUL)] })],
    ["who holds admin.users alone, giving themselves project.*", USER_MANAGER, () => admin.updateUserAction(USER_MANAGER, { permissions: [allow("admin.users"), allow("project.*"), deny(`project.${NUL}`)] })],
    ['an administrator, giving themselves "*" beside their preset', ADMINISTRATOR, () => admin.updateUserAction(ADMINISTRATOR, { permissions: [allow("*"), deny(NUL)] })],
    ['an administrator, creating a user with "*"', ADMINISTRATOR, () => admin.createUserAction({ username: "new-super", password: "password123", permissions: [allow("*"), deny(NUL)] })],
    ['an administrator, giving a role "*"', ADMINISTRATOR, () => admin.updateRoleAction(roleIds.administrator, { permissions: [...ADMIN_PRESET, allow("*"), deny(NUL)] })],
    ['who holds admin.roles, creating a role with "*"', ROLE_MANAGER, () => admin.createRoleAction({ name: "odd", permissions: [allow("*"), deny(NUL)] })],
  ])("refuses %s", async (_who, actor, call) => {
    await as(actor);
    await expectRefused(call);
  });

  it("over the API as over the actions", async () => {
    const before = await dbState();
    const user = await patch(USER_MANAGER, "users", USER_MANAGER, { permissions: [allow("*"), deny(NUL)] });
    const role = await patch(ADMINISTRATOR, "roles", roleIds.administrator, { permissions: [allow("*"), deny(NUL)] });
    expect([user.status, role.status]).toEqual([400, 400]);
    expect(await dbState()).toEqual(before);
  });

  it('leaves who holds "*" beside such an entry, saved before, alone', async () => {
    await UserModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(PLAIN) },
      { $set: { roles: [], permissions: [allow("*"), deny(NUL)] } },
    );
    await as(USER_MANAGER);
    await expectRefused(() => admin.disableUserAction(PLAIN), "HOLDS_MORE");
  });
});

describe("permissions as a client sends them", () => {
  it.each([
    ["a name with a control character", [allow(NUL)]],
    ["a name with a line break", [allow("admin.users\n")]],
    ["a name with a C1 control character", [allow("project.read\u0085")]],
    ["a limit that is bytes, read as none once saved", [allow("project.create", new Uint8Array([2]))]],
    ["a limit that is a list", [allow("project.create", [2])]],
    ["a limit that is a date", [allow("project.create", new Date(2))]],
    ["allow that is no yes or no", [{ name: "project.read", allow: "yes" } as never]],
    ["allow that is missing", [{ name: "project.read" } as never]],
    ["a name without end", [allow("project" + ".a".repeat(20_000))]],
    ["a list without end", Array.from({ length: 1001 }, (_, i) => allow(`own.${i}`))],
  ])("refuses %s, on a user and on a role", async (_what, permissions) => {
    await as(SUPER);
    await expectRefused(() => admin.updateUserAction(PLAIN, { permissions }));
    await expectRefused(() => admin.updateRoleAction(roleIds.user, { permissions }));
    await expectRefused(() => admin.createRoleAction({ name: "odd", permissions }));
  });

  it("names the entry that is none, and the most there may be", async () => {
    await as(SUPER);
    const refusal = (permissions: unknown) => admin.updateUserAction(PLAIN, { permissions: permissions as never });
    expect(await refusal([allow("project.read"), allow("admin.users\n")])).toEqual({
      refusal: "INVALID_PERMISSION",
      entry: "admin.users\uFFFD",
    });
    const long = await refusal([allow("a".repeat(300))]);
    expect(long).toEqual({ refusal: "INVALID_PERMISSION", entry: `${"a".repeat(40)}…` });
    // No name to say: its place in the list.
    expect(await refusal([allow("project.read"), { name: 5, allow: true }])).toEqual({ refusal: "INVALID_PERMISSION", entry: "#2" });
    expect(await refusal([null])).toEqual({ refusal: "INVALID_PERMISSION", entry: "#1" });
    expect(await refusal("project.read")).toEqual({ refusal: "INVALID_PERMISSIONS" });
    expect(await refusal(Array.from({ length: 1001 }, (_, i) => allow(`own.${i}`)))).toEqual({
      refusal: "TOO_MANY_PERMISSIONS",
      limit: 1000,
    });

    const answer = await patch(SUPER, "roles", roleIds.user, { permissions: [{ name: "project.read", allow: "yes" }] });
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ code: "INVALID_PERMISSION", entry: "project.read" });
  });

  it("refuses who may create 2 projects lifting their own limit by one that is bytes", async () => {
    await as(LIMIT_MANAGER);
    await expectRefused(() =>
      admin.updateUserAction(LIMIT_MANAGER, {
        permissions: [allow("admin.users"), allow("project.create", new Uint8Array([2]))],
      }),
    );
  });

  it("answers a name or a list without end with 400 at once: looking them up would stop the panel for everyone", async () => {
    await (await import("@/app/api/users/[userId]/route")).PATCH; // loaded before the clock starts
    for (const permissions of [
      [allow("server" + ".a".repeat(50_000))],
      Array.from({ length: 20_000 }, (_, i) => allow(`own.${i}`)),
    ]) {
      const started = performance.now();
      expect((await patch(USER_MANAGER, "users", USER_MANAGER, { permissions })).status).toBe(400);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it("still changes a user with the grants of 300 things they created", async () => {
    const grants = Array.from({ length: 300 }, (_, i) => allow(`server.read:65f0c0ffee00000000${String(i).padStart(6, "0")}`));
    await UserModel.updateOne({ _id: PLAIN }, { $set: { permissions: grants } });
    await as(ADMINISTRATOR);
    done(await admin.updateUserAction(PLAIN, { permissions: [...grants, allow("project.read")] }));
    expect((await doc(PLAIN))?.permissions).toHaveLength(301);
  });

  it("answers a user's name or mail address that is no text with 400, and changes nothing", async () => {
    const before = await dbState();
    expect((await patch(SUPER, "users", PLAIN, { username: null })).status).toBe(400);
    expect((await patch(SUPER, "users", PLAIN, { email: { $ne: null } })).status).toBe(400);
    expect(await dbState()).toEqual(before);
  });

  it("reads a role named in other spelling on a user as the guards do: who holds more stays out of reach", async () => {
    for (const roles of [["SUPERADMIN"], [" superadmin "]]) {
      await UserModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(PLAIN) }, { $set: { roles } } as never);
      await as(USER_MANAGER);
      await expectRefused(() => admin.resetUserPasswordAction(PLAIN), "HOLDS_MORE");
    }
  });

  it("takes names of one's own, and a limit as a number, as text, or none", async () => {
    await as(SUPER);
    const permissions = [
      allow("my module.do-this"),
      allow("project.create", 2),
      allow("projects.create", "2"),
      allow("files.upload", null),
    ];
    done(await admin.updateUserAction(PLAIN, { permissions }));
    expect((await doc(PLAIN))?.permissions).toHaveLength(4);
  });

  // null is something that was sent: it would be saved, so it is checked (and is no list).
  it.each([
    ["someone's roles, dropping the one that denies them something", CAPPED, () => admin.updateUserAction(CAPPED, { roles: null as never })],
    ["someone's permissions, dropping their own denials", DENIED_SUPER, () => admin.updateUserAction(DENIED_SUPER, { permissions: null as never })],
    ["a role's permissions, which no check could read again", SUPER, () => admin.updateRoleAction(roleIds.user, { permissions: null as never })],
    ["a new role's permissions", SUPER, () => admin.createRoleAction({ name: "odd", permissions: null as never })],
    ["whether someone is enabled", SUPER, () => admin.updateUserAction(PLAIN, { enabled: null as never })],
  ])("refuses null for %s", async (_what, actor, call) => {
    await as(actor);
    await expectRefused(call);
  });

  it("answers null for them with 400 over the API", async () => {
    const before = await dbState();
    const roles = await patch(CAPPED, "users", CAPPED, { roles: null });
    const permissions = await patch(DENIED_SUPER, "users", DENIED_SUPER, { permissions: null });
    const ofRole = await patch(SUPER, "roles", roleIds.user, { permissions: null });
    expect([roles.status, permissions.status, ofRole.status]).toEqual([400, 400, 400]);
    expect(await dbState()).toEqual(before);
  });

  it.each([[" ghost"], ["ghost "], ["\tGhost "]])(
    "refuses a new role %j, saved as the one a superadmin already names",
    async (name) => {
      await as(ADMINISTRATOR);
      await expectRefused(() => admin.createRoleAction({ name, permissions: [allow("project.read")] }), "HOLDS_MORE");
    },
  );
});

describe("roles decide in one order, whichever was created first", () => {
  // Within the roles a later one wins. The check and the guards must agree on
  // which is later: "yy-allow" and "zz-deny" deny, as "z" comes after "y".
  const BOTH = oid();
  beforeEach(async () => {
    await RoleModel.init(); // the index on the name, which the guards' query reads by
    await RoleModel.create({ name: "zz-deny", permissions: [deny("admin.system")] });
    await RoleModel.create({ name: "yy-allow", permissions: [allow("admin.users"), allow("admin.system")] });
    await UserModel.collection.insertOne(user(BOTH, "both", { roles: ["yy-allow", "zz-deny"] }));
  });

  it("refuses taking the role off oneself that denies something", async () => {
    await as(BOTH);
    await expectRefused(() => admin.updateUserAction(BOTH, { roles: ["yy-allow"] }), "GRANT_NOT_HELD");
  });

  it("refuses handing out what a role denies oneself", async () => {
    await as(BOTH);
    await expectRefused(
      () => admin.updateUserAction(USER_MANAGER, { permissions: [allow("admin.users"), allow("admin.system")] }),
      "GRANT_NOT_HELD",
    );
  });
});

describe("an account disabled meanwhile", () => {
  it.each([
    ["changes no user", () => import("@/lib/services/grant-limits").then((l) => l.assertMayChangeUser(SUPER, PLAIN, { roles: [] }))],
    ["creates no user", () => import("@/lib/services/grant-limits").then((l) => l.assertMayChangeUser(SUPER, null, { roles: [] }))],
    ["deletes no user", () => import("@/lib/services/grant-limits").then((l) => l.assertMayManageUser(SUPER, PLAIN, "delete"))],
    ["changes no role", () => import("@/lib/services/grant-limits").then((l) => l.assertMayChangeRole(SUPER, roleIds.user, { permissions: [] }))],
    ["is offered nothing", () => import("@/lib/services/grant-limits").then((l) => l.adminOffer(SUPER))],
  ])("%s", async (_what, check) => {
    await UserModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(SUPER) }, { $set: { enabled: false } });
    await expect(check()).rejects.toMatchObject({ statusCode: 403 });
  });
});

/** Runs `change` just before the `n`th of these calls on `model` reaches the database; `state.ran`: whether there was one. */
function beforeNth(model: object, methods: string[], n: number, change: () => Promise<unknown>) {
  const target = model as Record<string, (...args: unknown[]) => unknown>;
  const state = { calls: 0, ran: false };
  const restores = methods.map((method) => {
    const original = target[method].bind(model);
    const spy = vi.spyOn(target, method).mockImplementation((...args: unknown[]) => {
      const query = original(...args) as { exec: (...a: unknown[]) => Promise<unknown> };
      const exec = query.exec.bind(query);
      query.exec = async (...a: unknown[]) => {
        if (++state.calls === n) {
          state.ran = true;
          await change();
        }
        return exec(...a);
      };
      return query;
    });
    return () => spy.mockRestore();
  });
  return { state, restore: () => restores.forEach((restore) => restore()) };
}

/**
 * Sends `again` over and over, four at a time, while someone else sends
 * `change` (again for as long as it is answered 409): how often it had to be.
 */
async function against(again: (n: number) => Promise<Response>, change: () => Promise<Response>) {
  let over = false;
  let sent = 0;
  const senders = Array.from({ length: 4 }, async () => {
    while (!over) await again(sent++);
  });
  await new Promise((r) => setTimeout(r, 5 + Math.random() * 10));
  let tries = 0;
  let status = 409;
  while (status === 409 && tries < 300) {
    status = (await change()).status;
    tries++;
  }
  // Those on their way when it landed still arrive.
  await new Promise((r) => setTimeout(r, 5));
  over = true;
  await Promise.all(senders);
  return { tries, status };
}

describe("what is taken from someone stays taken, whatever they send meanwhile", () => {
  const ROUNDS = 12;
  const without = (name: string) => ADMIN_PRESET.filter((p) => p.name !== name);
  const superAgain = () =>
    UserModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(OTHER_SUPER) },
      { $set: { roles: ["superadmin"], updatedAt: new Date(0) } },
    );
  const presetAgain = () =>
    RoleModel.collection.updateOne({ name: "administrator" }, { $set: { permissions: ADMIN_PRESET, updatedAt: new Date(0) } });
  const ofRole = async () => ((await RoleModel.findById(roleIds.administrator).lean())?.permissions ?? []).map((p) => p.name);

  it("a superadmin demoted between any two steps of their own change", async () => {
    for (let n = 1, ran = true; ran; n++) {
      await superAgain();
      const { state, restore } = beforeNth(UserModel, ["findOne", "findOneAndUpdate"], n, () =>
        UserModel.collection.updateOne(
          { _id: new mongoose.Types.ObjectId(OTHER_SUPER) },
          { $set: { roles: [], updatedAt: new Date() }, $inc: { __v: 1 } },
        ),
      );
      try {
        await patch(OTHER_SUPER, "users", OTHER_SUPER, { roles: ["superadmin"] });
      } finally {
        restore();
      }
      ran = state.ran;
      if (ran) expect((await doc(OTHER_SUPER))?.roles, `demoted before step ${n}`).toEqual([]);
      else expect(n).toBeGreaterThan(2);
    }
  });

  it("a role cut down between any two steps of its holder's change to it", async () => {
    for (let n = 1, ran = true; ran; n++) {
      await presetAgain();
      const { state, restore } = beforeNth(RoleModel, ["find", "findOne", "findOneAndUpdate"], n, () =>
        RoleModel.collection.updateOne(
          { name: "administrator" },
          { $set: { permissions: without("nodes.manage"), updatedAt: new Date() }, $inc: { __v: 1 } },
        ),
      );
      try {
        await patch(ADMINISTRATOR, "roles", roleIds.administrator, { permissions: ADMIN_PRESET });
      } finally {
        restore();
      }
      ran = state.ran;
      if (ran) expect(await ofRole(), `cut down before step ${n}`).not.toContain("nodes.manage");
      else expect(n).toBeGreaterThan(2);
    }
  });

  it("the roles of a superadmin who keeps giving them to themselves", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await superAgain();
      const { tries } = await against(
        () => patch(OTHER_SUPER, "users", OTHER_SUPER, { roles: ["superadmin"] }),
        () => patch(SUPER, "users", OTHER_SUPER, { roles: [] }),
      );
      expect((await doc(OTHER_SUPER))?.roles, `round ${round}, after ${tries} tries`).toEqual([]);
    }
  });

  it("what a role gave, of a holder who keeps giving it back", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      await presetAgain();
      const { tries } = await against(
        () => patch(ADMINISTRATOR, "roles", roleIds.administrator, { permissions: ADMIN_PRESET }),
        () => patch(SUPER, "roles", roleIds.administrator, { permissions: without("nodes.manage") }),
      );
      expect(await ofRole(), `round ${round}, after ${tries} tries`).not.toContain("nodes.manage");
    }
  });

  // A superadmin's change is not refused for what the one it is about sends at
  // the same time: else they could keep it from ever going through.
  const CHANGES = 80;
  async function answered(again: (n: number) => Promise<Response>, change: () => Promise<Response>) {
    const statuses: number[] = [];
    await against(again, async () => {
      for (let i = 0; i < CHANGES; i++) statuses.push((await change()).status);
      return new Response(null);
    });
    return statuses;
  }

  it("a superadmin changes someone who changes themselves all the while, every time", async () => {
    const statuses = await answered(
      () => patch(OTHER_SUPER, "users", OTHER_SUPER, { email: "other-super@again.local" }),
      () => patch(SUPER, "users", OTHER_SUPER, { email: "other-super@decided.local" }),
    );
    expect(statuses).toEqual(Array(CHANGES).fill(200));
  });

  it("a superadmin changes a role its holder changes all the while, every time", async () => {
    const statuses = await answered(
      (n) =>
        patch(ADMINISTRATOR, "roles", roleIds.administrator, {
          permissions: n % 2 ? ADMIN_PRESET : [...ADMIN_PRESET].reverse(),
        }),
      () => patch(SUPER, "roles", roleIds.administrator, { description: "decided" }),
    );
    expect(statuses).toEqual(Array(CHANGES).fill(200));
  });

  // Nor is a change by who holds less than everything: their write goes
  // through only to what they checked, and nothing comes in between.
  it("an administrator changes someone who changes themselves all the while, every time", async () => {
    const statuses = await answered(
      () => patch(USER_MANAGER, "users", USER_MANAGER, { email: "user-manager@again.local" }),
      () => patch(ADMINISTRATOR, "users", USER_MANAGER, { email: "user-manager@decided.local" }),
    );
    expect(statuses).toEqual(Array(CHANGES).fill(200));
  });

  it("an administrator changes a role its holder changes all the while, every time", async () => {
    const readers = await RoleModel.create({ name: "readers", permissions: [allow("project.read")] });
    const id = readers._id.toString();
    await UserModel.updateOne({ _id: ROLE_MANAGER }, { $set: { roles: ["readers"] } });
    const statuses = await answered(
      (n) => patch(ROLE_MANAGER, "roles", id, { description: `again ${n}` }),
      () => patch(ADMINISTRATOR, "roles", id, { description: "decided" }),
    );
    expect(statuses).toEqual(Array(CHANGES).fill(200));
  });
});

describe("who holds everything decides whatever was changed meanwhile, but not on what makes them so", () => {
  const touched = (model: object, id: string, set: Record<string, unknown> = {}) => () =>
    (model as typeof UserModel).collection.updateOne(
      { _id: new mongoose.Types.ObjectId(id) },
      { $set: { ...set, updatedAt: new Date() } },
    );

  it.each([
    ["disables", "updateOne", () => admin.disableUserAction(PLAIN), { enabled: false }],
    ["changes", "findOneAndUpdate", () => admin.updateUserAction(PLAIN, { roles: [] }), { roles: [] }],
    ["deletes", "deleteOne", () => admin.deleteUserAction(PLAIN), null],
  ])("%s someone changed between the check and the write", async (_what, method, call, after) => {
    await as(SUPER);
    const restore = meanwhile(UserModel, [method], touched(UserModel, PLAIN));
    try {
      done(await call());
    } finally {
      restore();
    }
    const now = await doc(PLAIN);
    if (after) expect(now).toMatchObject(after);
    else expect(now).toBeNull();
  });

  it("changes a role they do not hold, changed between the check and the write", async () => {
    await as(SUPER);
    const restore = meanwhile(RoleModel, ["findOneAndUpdate"], touched(RoleModel, roleIds.user));
    try {
      done(await admin.updateRoleAction(roleIds.user, { permissions: [] }));
    } finally {
      restore();
    }
    expect((await RoleModel.findById(roleIds.user).lean())?.permissions).toEqual([]);
  });

  it("is refused on their own account", async () => {
    await as(SUPER);
    const restore = meanwhile(UserModel, ["findOneAndUpdate"], touched(UserModel, SUPER, { roles: [] }));
    try {
      expect(await admin.updateUserAction(SUPER, { roles: ["superadmin"] })).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect((await doc(SUPER))?.roles).toEqual([]);
  });

  it("is refused on a role they hold", async () => {
    await as(OTHER_SUPER);
    const restore = meanwhile(RoleModel, ["findOneAndUpdate"], touched(RoleModel, roleIds.superadmin, { permissions: [] }));
    try {
      expect(await admin.updateRoleAction(roleIds.superadmin, { permissions: [allow("*")] })).toMatchObject({
        refusal: "CHANGED_MEANWHILE",
      });
    } finally {
      restore();
    }
    expect((await RoleModel.findById(roleIds.superadmin).lean())?.permissions).toEqual([]);
  });

  it("is refused with a limit of their own: that is not everything", async () => {
    await UserModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(SUPER) },
      { $set: { permissions: [allow("project.create", 2)] } },
    );
    await as(SUPER);
    const restore = meanwhile(UserModel, ["updateOne"], touched(UserModel, PLAIN));
    try {
      expect(await admin.disableUserAction(PLAIN)).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
  });
});

describe("a change in the very millisecond of the one before it is still seen", () => {
  it("on a user", async () => {
    const { updateUser } = await import("@/lib/services/user.service");
    const at = new Date(1_700_000_000_000);
    const dated = () =>
      UserModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(PLAIN) }, { $set: { updatedAt: at } });
    await dated();
    await as(ADMINISTRATOR);
    const restore = meanwhile(UserModel, ["updateOne"], async () => {
      await updateUser(PLAIN, { roles: ["superadmin"] });
      await dated();
    });
    try {
      expect(await admin.disableUserAction(PLAIN)).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await doc(PLAIN)).toMatchObject({ enabled: true, roles: ["superadmin"] });
  });

  it("on a role", async () => {
    const { updateRole } = await import("@/lib/services/role.service");
    const at = new Date(1_700_000_000_000);
    const dated = () =>
      RoleModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(roleIds.user) }, { $set: { updatedAt: at } });
    await dated();
    await as(ADMINISTRATOR);
    const restore = meanwhile(RoleModel, ["findOneAndUpdate"], async () => {
      await updateRole(roleIds.user, { permissions: [allow("*")] });
      await dated();
    });
    try {
      expect(await admin.updateRoleAction(roleIds.user, { permissions: [] })).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect((await RoleModel.findById(roleIds.user).lean())?.permissions).toEqual([{ name: "*", allow: true }]);
  });
});
