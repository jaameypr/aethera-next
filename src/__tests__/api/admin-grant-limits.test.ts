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
