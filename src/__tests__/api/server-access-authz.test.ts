import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Who may change a server's access list (the server's Access tab, the
// per-server switches of the project's members). It takes server.settings on
// the server (or owning its project), and a holder of it who is not the
// owner hands out no more than they hold themselves:
//
// - only the permissions a server knows, and of them only those the caller holds;
// - not to or from someone who holds more on the server than the caller;
// - not to or from the project's owner or its admins: those are the owner's;
// - a new entry is for an existing, enabled account.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The access list is all these actions touch: the services that run servers stay out.
vi.mock("@/lib/services/server.service", () => ({}));
vi.mock("@/lib/services/blueprint.service", () => ({}));

const jar = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "access_token" && jar.token ? { value: jar.token } : undefined),
  }),
}));

const oid = () => new mongoose.Types.ObjectId().toString();

const OWNER = oid();
const ADMIN = oid();
const ADMIN2 = oid();
const MANAGER = oid();
const VIEWER = oid();
const KEEPER = oid(); // not in the project; server.settings and server.console on the server
const PLAIN = oid(); // not in the project; server.console on the server
const STRANGER = oid();
const TARGET = oid();
const DISABLED = oid();
const NOBODY = oid();

const KEY = "guarded";
const SERVER_ID = new mongoose.Types.ObjectId();
const SID = SERVER_ID.toString();

const ALL = ["server.start", "server.stop", "server.console", "server.files", "server.backups", "server.settings"];
const MANAGING = ALL.slice(0, 5);

let mongo: MongoMemoryServer;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let actions: typeof import("@/app/(app)/actions/servers");

const user = (id: string, username: string, enabled = true) => ({
  _id: new mongoose.Types.ObjectId(id),
  username,
  email: `${username}@test.local`,
  passwordHash: "x",
  enabled,
  roles: [],
  permissions: [],
});

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";

  await (await import("@/lib/db/connection")).connectDB();
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  actions = await import("@/app/(app)/actions/servers");

  const { UserModel } = await import("@/lib/db/models/user");
  await UserModel.collection.insertMany([
    user(OWNER, "owner"),
    user(ADMIN, "admin-one"),
    user(ADMIN2, "admin-two"),
    user(MANAGER, "manager"),
    user(VIEWER, "viewer"),
    user(KEEPER, "keeper"),
    user(PLAIN, "plain"),
    user(STRANGER, "stranger"),
    user(TARGET, "target"),
    user(DISABLED, "disabled", false),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const access = (id: string, permissions: string[]) => ({ userId: new mongoose.Types.ObjectId(id), permissions });

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  jar.token = "";
  await ProjectModel.deleteMany({});
  await ServerModel.collection.deleteMany({});
  await ProjectModel.collection.insertOne({
    name: "Guarded",
    key: KEY,
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [
      { userId: new mongoose.Types.ObjectId(ADMIN), role: "admin" },
      { userId: new mongoose.Types.ObjectId(ADMIN2), role: "admin" },
      { userId: new mongoose.Types.ObjectId(MANAGER), role: "manager" },
      { userId: new mongoose.Types.ObjectId(VIEWER), role: "viewer" },
    ],
  });
  await ServerModel.collection.insertOne({
    _id: SERVER_ID,
    name: "Survival",
    projectKey: KEY,
    identifier: "survival",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    access: [
      access(ADMIN, ALL),
      access(ADMIN2, ALL),
      access(MANAGER, MANAGING),
      access(KEEPER, ["server.settings", "server.console"]),
      access(PLAIN, ["server.console"]),
    ],
  });
});

async function as(userId: string) {
  jar.token = (await signAccessToken(userId, [])).token;
}

async function accessList() {
  const server = await ServerModel.collection.findOne({ _id: SERVER_ID });
  return JSON.parse(JSON.stringify(server!.access)) as { userId: string; permissions: string[] }[];
}

async function permissionsOf(userId: string) {
  return (await accessList()).find((a) => a.userId === userId)?.permissions;
}

async function expectRefused(call: () => Promise<unknown>) {
  const before = await accessList();
  await expect(call()).rejects.toThrow();
  expect(await accessList()).toEqual(before);
}

const grant = (actor: string, userId: unknown, permissions: unknown) =>
  as(actor).then(() => actions.grantServerAccessAction({ serverId: SID, userId, permissions } as never));
const update = (actor: string, userId: unknown, permissions: unknown) =>
  as(actor).then(() => actions.updateServerAccessAction({ serverId: SID, userId, permissions } as never));
const remove = (actor: string, userId: unknown) =>
  as(actor).then(() => actions.removeServerMemberAction({ serverId: SID, userId } as never));

describe("grantServerAccessAction", () => {
  it.each([
    ["someone outside the project, to themselves", STRANGER, STRANGER, ALL],
    ["a viewer, to themselves", VIEWER, VIEWER, ["server.console"]],
    ["a manager without server.settings", MANAGER, TARGET, ["server.console"]],
    ["a holder of server.settings, a permission they do not hold", KEEPER, TARGET, ["server.files"]],
    ["a holder of server.settings, a permission no server knows", KEEPER, TARGET, ["*"]],
    ["the owner, a permission no server knows", OWNER, TARGET, ["server.anything"]],
    ["the owner, permissions that are no list", OWNER, TARGET, { $each: ALL }],
    ["the owner, to a disabled account", OWNER, DISABLED, ["server.console"]],
    ["the owner, to an account that does not exist", OWNER, NOBODY, ["server.console"]],
    ["the owner, to an id that is a query", OWNER, { $ne: null }, ["server.console"]],
  ])("refuses %s", async (_who, actor, target, permissions) => {
    await expectRefused(() => grant(actor, target, permissions));
  });

  it("lets the owner grant every permission", async () => {
    await grant(OWNER, TARGET, ALL);
    expect(await permissionsOf(TARGET)).toEqual(ALL);
  });

  it("lets an admin grant what they hold", async () => {
    await grant(ADMIN, TARGET, ["server.console", "server.files"]);
    expect(await permissionsOf(TARGET)).toEqual(["server.console", "server.files"]);
  });

  it("lets a holder of server.settings grant what they hold themselves", async () => {
    await grant(KEEPER, TARGET, ["server.settings", "server.console"]);
    expect(await permissionsOf(TARGET)).toEqual(["server.settings", "server.console"]);
  });
});

describe("updateServerAccessAction", () => {
  it.each([
    ["a holder of server.settings, giving themselves every permission", KEEPER, KEEPER, ALL],
    ["a holder of server.settings, changing who holds more than they do", KEEPER, MANAGER, ["server.console"]],
    ["a holder of server.settings, stripping an admin", KEEPER, ADMIN, []],
    ["an admin, changing another admin (the owner's to change)", ADMIN, ADMIN2, ["server.console"]],
    ["an admin, changing the owner", ADMIN, OWNER, ["server.console"]],
    ["someone without server.settings, changing themselves", PLAIN, PLAIN, ALL],
    ["the owner, a permission no server knows", OWNER, MANAGER, ["server.console", "*"]],
  ])("refuses %s", async (_who, actor, target, permissions) => {
    await expectRefused(() => update(actor, target, permissions));
  });

  it("lets a holder of server.settings change who holds no more than they do, within what they hold", async () => {
    await update(KEEPER, PLAIN, ["server.settings", "server.console"]);
    expect(await permissionsOf(PLAIN)).toEqual(["server.settings", "server.console"]);
  });

  it("lets an admin change a manager", async () => {
    await update(ADMIN, MANAGER, ["server.console"]);
    expect(await permissionsOf(MANAGER)).toEqual(["server.console"]);
  });

  it("lets the owner change an admin", async () => {
    await update(OWNER, ADMIN, ["server.console"]);
    expect(await permissionsOf(ADMIN)).toEqual(["server.console"]);
  });
});

describe("removeServerMemberAction", () => {
  it.each([
    ["a holder of server.settings, removing an admin", KEEPER, ADMIN],
    ["a holder of server.settings, removing who holds more than they do", KEEPER, MANAGER],
    ["an admin, removing another admin", ADMIN, ADMIN2],
    ["a manager without server.settings", MANAGER, PLAIN],
    ["someone outside the project", STRANGER, PLAIN],
  ])("refuses %s", async (_who, actor, target) => {
    await expectRefused(() => remove(actor, target));
  });

  it.each([
    ["a holder of server.settings, who holds no more than they do", KEEPER, PLAIN],
    ["an admin, a manager", ADMIN, MANAGER],
    ["the owner, an admin", OWNER, ADMIN],
  ])("lets %s go", async (_who, actor, target) => {
    await remove(actor, target);
    expect(await permissionsOf(target)).toBeUndefined();
  });
});
