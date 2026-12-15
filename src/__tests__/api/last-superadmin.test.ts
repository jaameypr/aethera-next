import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Someone always holds everything. Nobody gives what they do not hold, so
// once no enabled account holds "*" in full, none ever would again: the last
// one is not deleted or disabled, and nothing is taken from it, by its own
// entries, its roles, or what is in them; not by two at once either.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/services/smtp-module.service", () => ({
  sendPasswordResetMail: vi.fn(async () => ({ sent: false })),
}));

const jar = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "access_token" && jar.token ? { value: jar.token } : undefined),
    // Who resets their own password goes on with a new token.
    set: (name: string, value: string) => void (name === "access_token" && (jar.token = value)),
  }),
}));

const oid = () => new mongoose.Types.ObjectId().toString();
const BY_ROLE = oid(); // "*" by the role "superadmin"
const BY_ENTRY = oid(); // "*" by an entry of their own
const ADMIN = oid(); // the accounts and the roles, and not everything
const PLAIN = oid();

const EVERYTHING = { name: "*", allow: true };
const DENIAL = { name: "admin.system", allow: false };
const LAST = { refusal: "LAST_SUPERADMIN" };

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RoleModel: typeof import("@/lib/db/models/role").RoleModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let admin: typeof import("@/app/(app)/actions/admin");
let adminOffer: typeof import("@/lib/services/grant-limits").adminOffer;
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
  adminOffer = (await import("@/lib/services/grant-limits")).adminOffer;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const user = (id: string, username: string, extra: Record<string, unknown> = {}) => ({
  _id: new mongoose.Types.ObjectId(id),
  username,
  email: `${username}@test.local`,
  passwordHash: "x",
  enabled: true,
  roles: [],
  permissions: [],
  ...extra,
});

/** The accounts: ADMIN and PLAIN, and those of these that are given. */
async function accounts(...superadmins: ("role" | "entry")[]) {
  await UserModel.deleteMany({});
  await UserModel.collection.insertMany([
    user(ADMIN, "admin", { roles: ["accounts"] }),
    user(PLAIN, "plain", { roles: ["shared"] }),
    ...(superadmins.includes("role") ? [user(BY_ROLE, "by-role", { roles: ["superadmin", "shared"] })] : []),
    ...(superadmins.includes("entry") ? [user(BY_ENTRY, "by-entry", { permissions: [EVERYTHING] })] : []),
  ]);
}

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  jar.token = "";
  await RoleModel.deleteMany({});
  const roles = await RoleModel.create([
    { name: "superadmin", permissions: [EVERYTHING] },
    { name: "shared", permissions: [{ name: "project.read", allow: true }] },
    { name: "accounts", permissions: [{ name: "admin.*", allow: true }, { name: "project.*", allow: true }] },
  ]);
  for (const role of roles) roleIds[role.name] = role._id.toString();
});

async function as(userId: string) {
  jar.token = (await signAccessToken(userId, [])).token;
}

async function dbState() {
  const [users, roles] = await Promise.all([
    UserModel.collection.find({}).sort({ username: 1 }).toArray(),
    RoleModel.collection.find({}).sort({ name: 1 }).toArray(),
  ]);
  return JSON.parse(JSON.stringify({ users, roles }));
}

/** Every way there is to take something from the one account that holds everything. */
const ways: [string, () => Promise<unknown>][] = [
  ["taking its role away", () => admin.updateUserAction(BY_ROLE, { roles: ["shared"] })],
  ["denying it something", () => admin.updateUserAction(BY_ROLE, { permissions: [DENIAL] })],
  ["limiting it in something", () => admin.updateUserAction(BY_ROLE, { permissions: [{ name: "project.create", allow: true, value: 3 }] })],
  ["deleting it", () => admin.deleteUserAction(BY_ROLE)],
  ["emptying its role", () => admin.updateRoleAction(roleIds.superadmin, { permissions: [] })],
  ["denying something in its role", () => admin.updateRoleAction(roleIds.superadmin, { permissions: [EVERYTHING, DENIAL] })],
  ["denying something in another role of its", () => admin.updateRoleAction(roleIds.shared, { permissions: [DENIAL] })],
];
const deletingItsRole: (typeof ways)[number] = ["deleting its role", () => admin.deleteRoleAction(roleIds.superadmin)];

describe("the last account that holds everything", () => {
  it.each([...ways, deletingItsRole])("refuses %s", async (_what, call) => {
    await accounts("role");
    await as(BY_ROLE);
    const before = await dbState();
    expect(await call()).toEqual(LAST);
    expect(await dbState()).toEqual(before);
  });

  it("does not let a role go that someone holds, whoever else holds everything", async () => {
    await accounts("role", "entry");
    await as(BY_ROLE);
    expect(await deletingItsRole[1]()).toEqual({ refusal: "ROLE_IN_USE" });
  });

  it.each(ways)("allows %s once another one holds everything too", async (_what, call) => {
    await accounts("role", "entry");
    await as(BY_ROLE);
    expect((await call()) ?? {}).not.toHaveProperty("refusal");
  });

  it("refuses taking its own entry away, also with the other one disabled", async () => {
    await accounts("role", "entry");
    await UserModel.updateOne({ _id: BY_ROLE }, { $set: { enabled: false } });
    await as(BY_ENTRY);
    expect(await admin.updateUserAction(BY_ENTRY, { permissions: [] })).toEqual(LAST);
    expect(await admin.deleteUserAction(BY_ENTRY)).toEqual(LAST);
    // The disabled one is nobody's last.
    expect((await admin.deleteUserAction(BY_ROLE)) ?? {}).not.toHaveProperty("refusal");
  });

  it("still changes what takes nothing from it", async () => {
    await accounts("role");
    await as(BY_ROLE);
    const updated = await admin.updateUserAction(BY_ROLE, { email: "new@test.local", permissions: [EVERYTHING], roles: [] });
    expect(updated).toMatchObject({ email: "new@test.local", roles: [] });
    expect(await admin.resetUserPasswordAction(BY_ROLE)).toHaveProperty("tempPassword");
    // Its role is not what makes it one any more.
    expect((await admin.deleteRoleAction(roleIds.superadmin)) ?? {}).not.toHaveProperty("refusal");
  });

  it("leaves the others to who manages them, where no account holds everything", async () => {
    await accounts();
    await as(ADMIN);
    expect(await admin.updateUserAction(PLAIN, { roles: [] })).toMatchObject({ roles: [] });
    expect((await admin.disableUserAction(PLAIN)) ?? {}).not.toHaveProperty("refusal");
    expect((await admin.deleteRoleAction(roleIds.shared)) ?? {}).not.toHaveProperty("refusal");
  });

  it("answers the API with 409 and the code", async () => {
    await accounts("role");
    const { token } = await signAccessToken(BY_ROLE, []);
    const send = (method: string, path: string, body?: unknown) =>
      new NextRequest(`http://localhost/api/${path}`, {
        method,
        headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const users = await import("@/app/api/users/[userId]/route");
    const roles = await import("@/app/api/roles/[roleId]/route");
    const ofUser = { params: Promise.resolve({ userId: BY_ROLE }) };
    const ofRole = { params: Promise.resolve({ roleId: roleIds.superadmin }) };
    for (const answer of [
      await users.PATCH(send("PATCH", `users/${BY_ROLE}`, { roles: [] }), ofUser),
      await users.DELETE(send("DELETE", `users/${BY_ROLE}`), ofUser),
      await roles.PATCH(send("PATCH", `roles/${roleIds.superadmin}`, { permissions: [] }), ofRole),
      await roles.DELETE(send("DELETE", `roles/${roleIds.superadmin}`), ofRole),
    ]) {
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({ code: "LAST_SUPERADMIN" });
    }
    const shared = { params: Promise.resolve({ roleId: roleIds.shared }) };
    const held = await roles.DELETE(send("DELETE", `roles/${roleIds.shared}`), shared);
    expect(held.status).toBe(409);
    expect(await held.json()).toMatchObject({ code: "ROLE_IN_USE" });
  });
});

describe("two who hold everything, taking it from each other at once", () => {
  // Each sees the other still there: only one of the two may go through.
  it.each([
    ["by disabling", () => admin.disableUserAction(BY_ENTRY), () => admin.disableUserAction(BY_ROLE)],
    ["by deleting", () => admin.deleteUserAction(BY_ENTRY), () => admin.deleteUserAction(BY_ROLE)],
    ["by their entries", () => admin.updateUserAction(BY_ENTRY, { permissions: [DENIAL] }), () => admin.updateUserAction(BY_ROLE, { permissions: [DENIAL] })],
    ["by the role and by an entry", () => admin.updateUserAction(BY_ENTRY, { permissions: [] }), () => admin.updateRoleAction(roleIds.superadmin, { permissions: [] })],
  ])("leaves one, %s", async (_how, one, other) => {
    for (let round = 0; round < 8; round++) {
      await accounts("role", "entry");
      await RoleModel.updateOne({ name: "superadmin" }, { $set: { permissions: [EVERYTHING] } });
      const tokens = [(await signAccessToken(BY_ROLE, [])).token, (await signAccessToken(BY_ENTRY, [])).token];
      // Both are past the token (the mocked jar is one for all) before either is checked.
      jar.token = tokens[0];
      const first = one();
      await Promise.resolve();
      jar.token = tokens[1];
      await Promise.allSettled([first, other()]);

      const roles = new Map((await RoleModel.find().lean()).map((r) => [r.name, r.permissions]));
      const { heldWith, holdsEverything } = await import("@/lib/grant-rules");
      const left = (await UserModel.find({ enabled: true }).lean()).filter((u) =>
        holdsEverything(heldWith(u.permissions, u.roles, roles)),
      );
      expect(left.length, `round ${round}`).toBeGreaterThan(0);
    }
  });
});

describe("what the admin pages are told of the user's own", () => {
  it("is what they hold, and whether they alone hold everything", async () => {
    await accounts("role");
    expect(await adminOffer(BY_ROLE)).toMatchObject({
      self: { roles: ["superadmin", "shared"], permissions: [] },
      onlySuperadmin: true,
    });
    expect((await adminOffer(ADMIN)).onlySuperadmin).toBe(false);

    await accounts("role", "entry");
    expect((await adminOffer(BY_ROLE)).onlySuperadmin).toBe(false);
    await UserModel.updateOne({ _id: BY_ENTRY }, { $set: { enabled: false } });
    expect((await adminOffer(BY_ROLE)).onlySuperadmin).toBe(true);
  });
});
