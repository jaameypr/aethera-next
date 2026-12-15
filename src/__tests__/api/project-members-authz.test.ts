import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Who may change a project and its members. A server action is a public POST
// endpoint: it must decide on its own who may call it, whatever the page
// offers. The rules (the API routes keep the same ones):
//
// - rename: the project's owner and its admins;
// - members (add, change a role, remove): the owner, and its admins for the
//   members below them (managers, viewers); only the owner makes or unmakes an
//   admin. The owner is no member: no one changes or removes them.
// - a new member is an existing, enabled account; a role is admin, manager or viewer;
// - create: `project.create` (also under its old name `projects.create`), up
//   to the limit its entry names;
// - finding users by name: for who may add someone (owner or admin of a
//   project, or who holds server.settings on a server), as text, not a pattern.
// - the server permissions a role brings, an admin gives on each server only
//   as far as they hold them there (the owner gives them all);
// - a change goes through only while what was checked still holds (the
//   caller's role, the member's), else it is refused as changed meanwhile;
// - a project the caller is not in is not told apart from none (404).

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/** The cookie the actions read the session from. */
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
const LEGACY = oid();
const VIEWER = oid();
const STRANGER = oid();
const TARGET = oid();
const DISABLED = oid();
const KEEPER = oid(); // not in the project; holds server.settings on its server
const CREATOR = oid(); // project.create
const LEGACY_CREATOR = oid(); // projects.create, through a role
const PRESET_ADMIN = oid(); // project.*, through a role (the "Administrator" preset)
const LIMITED = oid(); // project.create with a limit of 1
const DENIED = oid(); // project.create from a role, denied on the user
const LEGACY_LIMITED = oid(); // projects.create up to 1 from a role, project.create (no limit) on the user
const LIMITED_BY_OLD_NAME = oid(); // project.create from a role, projects.create up to 1 on the user
const NOBODY = oid(); // no account

const KEY = "guarded";
const SERVER_ID = new mongoose.Types.ObjectId();

let mongo: MongoMemoryServer;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RoleModel: typeof import("@/lib/db/models/role").RoleModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let actions: typeof import("@/app/(app)/actions/projects");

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
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  RoleModel = (await import("@/lib/db/models/role")).RoleModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  actions = await import("@/app/(app)/actions/projects");

  await RoleModel.create([
    { name: "legacy-creators", permissions: [{ name: "projects.create", allow: true }] },
    { name: "administrators", permissions: [{ name: "project.*", allow: true }] },
    { name: "creators", permissions: [{ name: "project.create", allow: true }] },
    { name: "legacy-limited", permissions: [{ name: "projects.create", allow: true, value: 1 }] },
  ]);
  await UserModel.collection.insertMany([
    user(OWNER, "owner"),
    user(ADMIN, "admin-one"),
    user(ADMIN2, "admin-two"),
    user(MANAGER, "manager"),
    user(LEGACY, "legacy"),
    user(VIEWER, "viewer"),
    user(STRANGER, "stranger"),
    user(TARGET, "target"),
    user(DISABLED, "target-disabled", { enabled: false }),
    user(KEEPER, "keeper"),
    user(CREATOR, "creator", { permissions: [{ name: "project.create", allow: true }] }),
    user(LEGACY_CREATOR, "legacy-creator", { roles: ["legacy-creators"] }),
    user(PRESET_ADMIN, "preset-admin", { roles: ["administrators"] }),
    user(LIMITED, "limited", { permissions: [{ name: "project.create", allow: true, value: 1 }] }),
    user(DENIED, "denied", { roles: ["creators"], permissions: [{ name: "project.create", allow: false }] }),
    user(LEGACY_LIMITED, "legacy-limited", {
      roles: ["legacy-limited"],
      permissions: [{ name: "project.create", allow: true }],
    }),
    user(LIMITED_BY_OLD_NAME, "limited-by-old-name", {
      roles: ["creators"],
      permissions: [{ name: "projects.create", allow: true, value: 1 }],
    }),
    ...Array.from({ length: 12 }, (_, i) => user(oid(), `bulk${String(i).padStart(2, "0")}`)),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const member = (id: string, role: string) => ({ userId: new mongoose.Types.ObjectId(id), role });
const access = (id: string, permissions: string[]) => ({ userId: new mongoose.Types.ObjectId(id), permissions });
const ALL = ["server.start", "server.stop", "server.console", "server.files", "server.backups", "server.settings"];
const MANAGING = ALL.slice(0, 5);

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  jar.token = "";
  await ProjectModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  await ServerModel.collection.deleteMany({});
  await ProjectModel.collection.insertOne({
    name: "Guarded",
    key: KEY,
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [
      member(ADMIN, "admin"),
      member(ADMIN2, "admin"),
      member(MANAGER, "manager"),
      member(LEGACY, "member"),
      member(VIEWER, "viewer"),
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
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
      access(LEGACY, MANAGING),
      access(KEEPER, ["server.settings"]),
    ],
  });
});

async function as(userId: string) {
  jar.token = (await signAccessToken(userId, [])).token;
}

/** Everything an action here could change. */
async function dbState() {
  const [projects, servers, logs] = await Promise.all([
    ProjectModel.collection.find({}, { projection: { updatedAt: 0 } }).sort({ key: 1 }).toArray(),
    ServerModel.collection.find({}).toArray(),
    ProjectLogModel.countDocuments(),
  ]);
  return JSON.parse(JSON.stringify({ projects, servers, logs }));
}

async function project() {
  return (await ProjectModel.findOne({ key: KEY }).lean())!;
}

async function roleOf(userId: string) {
  return (await project()).members.find((m) => m.userId.toString() === userId)?.role;
}

async function serverAccessOf(userId: string) {
  const server = await ServerModel.collection.findOne({ _id: SERVER_ID });
  return (server!.access as { userId: unknown; permissions: string[] }[]).find((a) => String(a.userId) === userId)
    ?.permissions;
}

/**
 * The action is refused, and nothing in the database changed: it throws, or
 * answers with a refusal (with `refusal`, that one: the code its page says in
 * its user's words).
 */
async function expectRefused(call: () => Promise<unknown>, refusal?: Record<string, unknown> | string) {
  const before = await dbState();
  const outcome = await call().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if ("value" in outcome) {
    expect(outcome.value).toMatchObject(
      typeof refusal === "object" ? refusal : { refusal: refusal ?? expect.any(String) },
    );
  } else {
    expect(refusal, `threw ${String(outcome.error)}`).toBeUndefined();
  }
  expect(await dbState()).toEqual(before);
}

/**
 * Lets `change` land between an action's check and its write: the first call
 * of `method` on `model` runs it just before the database is asked,
 * as a request at the same time would. A query stays a query (`.lean()` and
 * the like still chain); `create` runs it before it saves.
 */
function meanwhile(model: object, method: string, change: () => Promise<unknown>) {
  const target = model as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method].bind(model);
  let ran = false;
  const spy = vi.spyOn(target, method).mockImplementation((...args: unknown[]) => {
    if (ran) return original(...args);
    ran = true;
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

/** Sets a member's role in the database, as the owner's request at the same time would. */
const setRole = (userId: string, role: string) =>
  ProjectModel.collection.updateOne(
    { key: KEY, "members.userId": new mongoose.Types.ObjectId(userId) },
    { $set: { "members.$.role": role } },
  );

async function api(userId: string, method: string, path: string, body?: unknown) {
  const { token } = await signAccessToken(userId, []);
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = <P extends Record<string, string>>(p: P) => ({ params: Promise.resolve(p) });

// ---------------------------------------------------------------------------
// addProjectMemberAction
// ---------------------------------------------------------------------------

describe("addProjectMemberAction", () => {
  const add = (actor: string, data: Record<string, unknown>) =>
    as(actor).then(() => actions.addProjectMemberAction({ projectKey: KEY, ...data } as never));

  it.each([
    ["someone outside the project, adding themselves as an admin", STRANGER, { userId: STRANGER, role: "admin" }],
    ["someone outside the project, adding someone else", STRANGER, { userId: TARGET, role: "viewer" }],
    ["a viewer", VIEWER, { userId: TARGET, role: "viewer" }],
    ["a manager", MANAGER, { userId: TARGET, role: "viewer" }],
    ['a member of the old "member" role', LEGACY, { userId: TARGET, role: "viewer" }],
    ["who holds server.settings on a server of it, but is not in the project", KEEPER, { userId: TARGET, role: "viewer" }],
    ["an admin making someone an admin: only the owner does", ADMIN, { userId: TARGET, role: "admin" }],
  ])("refuses %s", async (_who, actor, data) => {
    await expectRefused(() => add(actor, data));
  });

  it.each([
    ["a role that is none", { userId: TARGET, role: "owner" }],
    ["a role that is a query", { userId: TARGET, role: { $ne: null } }],
    ["a disabled account", { userId: DISABLED, role: "viewer" }],
    ["an account that does not exist", { userId: NOBODY, role: "viewer" }],
    ["an id that is none", { userId: "not-an-id", role: "viewer" }],
    ["an id that is a query", { userId: { $ne: null }, role: "viewer" }],
    ["the owner themselves", { userId: OWNER, role: "admin" }],
    ["someone who is a member already", { userId: VIEWER, role: "admin" }],
  ])("refuses the owner adding %s", async (_what, data) => {
    await expectRefused(() => add(OWNER, data));
  });

  it("refuses a project key that is a query, which would find a project the caller is not in", async () => {
    await expectRefused(() =>
      as(STRANGER).then(() =>
        actions.addProjectMemberAction({ projectKey: { $ne: null }, userId: STRANGER, role: "admin" } as never),
      ),
    );
  });

  it("refuses a project that does not exist", async () => {
    await expectRefused(() =>
      as(OWNER).then(() => actions.addProjectMemberAction({ projectKey: "nope", userId: TARGET, role: "viewer" })),
    );
  });

  it("lets the owner add an admin, who gets the admin's server permissions", async () => {
    await add(OWNER, { userId: TARGET, role: "admin" });

    expect(await roleOf(TARGET)).toBe("admin");
    expect(await serverAccessOf(TARGET)).toEqual(ALL);
  });

  it.each(["manager", "viewer"])("lets an admin add a %s", async (role) => {
    await add(ADMIN, { userId: TARGET, role });

    expect(await roleOf(TARGET)).toBe(role);
  });

  it("lets an admin add a manager with no more on a server than the admin holds there", async () => {
    // The owner narrowed the admin on this server.
    await ServerModel.collection.updateOne(
      { _id: SERVER_ID, "access.userId": new mongoose.Types.ObjectId(ADMIN) },
      { $set: { "access.$.permissions": ["server.start", "server.console"] } },
    );
    await add(ADMIN, { userId: TARGET, role: "manager" });

    expect(await roleOf(TARGET)).toBe("manager");
    expect(await serverAccessOf(TARGET)).toEqual(["server.start", "server.console"]);
  });

  it("lets the owner add a manager with all a manager's server permissions", async () => {
    await add(OWNER, { userId: TARGET, role: "manager" });
    expect(await serverAccessOf(TARGET)).toEqual(MANAGING);
  });

  it("refuses an admin made a viewer between the check and the write", async () => {
    await as(ADMIN);
    const restore = meanwhile(ProjectModel, "updateOne", () => setRole(ADMIN, "viewer"));
    try {
      expect(await actions.addProjectMemberAction({ projectKey: KEY, userId: TARGET, role: "manager" })).toMatchObject({
        refusal: "CHANGED_MEANWHILE",
      });
    } finally {
      restore();
    }
    expect(await roleOf(TARGET)).toBeUndefined();
    expect(await serverAccessOf(TARGET)).toBeUndefined();
  });

  it("keeps the id it is given in capitals as the one id it is", async () => {
    await add(OWNER, { userId: TARGET.toUpperCase(), role: "viewer" });
    expect(await roleOf(TARGET)).toBe("viewer");
  });
});

// ---------------------------------------------------------------------------
// updateProjectMemberRoleAction
// ---------------------------------------------------------------------------

describe("updateProjectMemberRoleAction", () => {
  const change = (actor: string, userId: unknown, role: unknown) =>
    as(actor).then(() => actions.updateProjectMemberRoleAction({ projectKey: KEY, userId, role } as never));

  it.each([
    ["someone outside the project", STRANGER, MANAGER, "viewer"],
    ["a viewer promoting themselves", VIEWER, VIEWER, "admin"],
    ["a manager promoting themselves", MANAGER, MANAGER, "admin"],
    ["a manager changing a viewer", MANAGER, VIEWER, "manager"],
    ["an admin making a manager an admin", ADMIN, MANAGER, "admin"],
    ["an admin demoting another admin", ADMIN, ADMIN2, "viewer"],
    ["an admin demoting themselves", ADMIN, ADMIN, "viewer"],
    ["the owner changing the owner, who is no member", OWNER, OWNER, "viewer"],
    ["the owner, with a role that is none", OWNER, MANAGER, "superuser"],
    ["the owner, with no role at all", OWNER, MANAGER, undefined],
    ["the owner, with someone who is not in the project", OWNER, TARGET, "viewer"],
  ])("refuses %s", async (_who, actor, target, role) => {
    await expectRefused(() => change(actor, target, role));
  });

  it("lets the owner change a member named by an id in capitals", async () => {
    await change(OWNER, MANAGER.toUpperCase(), "viewer");
    expect(await roleOf(MANAGER)).toBe("viewer");
  });

  it("refuses an admin changing someone the owner made an admin meanwhile", async () => {
    await as(ADMIN);
    const restore = meanwhile(ProjectModel, "updateOne", () => setRole(MANAGER, "admin"));
    try {
      expect(
        await actions.updateProjectMemberRoleAction({ projectKey: KEY, userId: MANAGER, role: "viewer" }),
      ).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await roleOf(MANAGER)).toBe("admin");
    expect(await serverAccessOf(MANAGER)).toEqual(MANAGING);
  });

  it("lets an admin make a viewer a manager with no more on a server than the admin holds there", async () => {
    await ServerModel.collection.updateOne(
      { _id: SERVER_ID, "access.userId": new mongoose.Types.ObjectId(ADMIN) },
      { $set: { "access.$.permissions": ["server.console"] } },
    );
    await change(ADMIN, VIEWER, "manager");
    expect(await serverAccessOf(VIEWER)).toEqual(["server.console"]);
  });

  it("lets the owner make a manager an admin, with the admin's server permissions", async () => {
    await change(OWNER, MANAGER, "admin");

    expect(await roleOf(MANAGER)).toBe("admin");
    expect(await serverAccessOf(MANAGER)).toEqual(ALL);
  });

  it("lets the owner demote an admin", async () => {
    await change(OWNER, ADMIN, "viewer");

    expect(await roleOf(ADMIN)).toBe("viewer");
    expect(await serverAccessOf(ADMIN)).toBeUndefined();
  });

  it.each([
    ["a manager", MANAGER],
    ['a member of the old "member" role', LEGACY],
  ])("lets an admin make %s a viewer", async (_who, target) => {
    await change(ADMIN, target, "viewer");

    expect(await roleOf(target)).toBe("viewer");
  });
});

// ---------------------------------------------------------------------------
// removeProjectMemberAction
// ---------------------------------------------------------------------------

describe("removeProjectMemberAction", () => {
  const remove = (actor: string, userId: unknown) =>
    as(actor).then(() => actions.removeProjectMemberAction({ projectKey: KEY, userId } as never));

  it.each([
    ["someone outside the project", STRANGER, VIEWER],
    ["a viewer", VIEWER, MANAGER],
    ["a manager", MANAGER, VIEWER],
    ["an admin removing another admin", ADMIN, ADMIN2],
    ["an admin removing themselves", ADMIN, ADMIN],
    ["the owner removing the owner", OWNER, OWNER],
  ])("refuses %s", async (_who, actor, target) => {
    await expectRefused(() => remove(actor, target));
  });

  it("lets the owner remove an admin, with their server access", async () => {
    await remove(OWNER, ADMIN);

    expect(await roleOf(ADMIN)).toBeUndefined();
    expect(await serverAccessOf(ADMIN)).toBeUndefined();
  });

  it.each([
    ["a viewer", VIEWER],
    ["a manager", MANAGER],
  ])("lets an admin remove %s", async (_who, target) => {
    await remove(ADMIN, target);

    expect(await roleOf(target)).toBeUndefined();
  });

  it("refuses an admin removing someone the owner made an admin meanwhile", async () => {
    await as(ADMIN);
    const restore = meanwhile(ProjectModel, "updateOne", () => setRole(MANAGER, "admin"));
    try {
      expect(await actions.removeProjectMemberAction({ projectKey: KEY, userId: MANAGER })).toMatchObject({
        refusal: "CHANGED_MEANWHILE",
      });
    } finally {
      restore();
    }
    expect(await roleOf(MANAGER)).toBe("admin");
  });
});

describe("a member the owner makes an admin while an admin's change is checked", () => {
  /** Makes MANAGER an admin just before the `n`th read of a project; `state.ran`: whether there was one. */
  function promotedBeforeRead(n: number) {
    const target = ProjectModel as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = target.findOne.bind(ProjectModel);
    const state = { calls: 0, ran: false };
    const spy = vi.spyOn(target, "findOne").mockImplementation((...args: unknown[]) => {
      const query = original(...args) as { exec: (...a: unknown[]) => Promise<unknown> };
      const exec = query.exec.bind(query);
      query.exec = async (...a: unknown[]) => {
        if (++state.calls === n) {
          state.ran = true;
          await setRole(MANAGER, "admin");
        }
        return exec(...a);
      };
      return query;
    });
    return { state, restore: () => spy.mockRestore() };
  }

  it.each([
    ["removed", () => actions.removeProjectMemberAction({ projectKey: KEY, userId: MANAGER })],
    ["made a viewer", () => actions.updateProjectMemberRoleAction({ projectKey: KEY, userId: MANAGER, role: "viewer" })],
  ])("is not %s, whichever read it lands before", async (_what, call) => {
    await as(ADMIN);
    for (let n = 1, ran = true; ran; n++) {
      await ProjectModel.collection.updateOne(
        { key: KEY },
        { $set: { members: [member(ADMIN, "admin"), member(MANAGER, "manager")] } },
      );
      const { state, restore } = promotedBeforeRead(n);
      try {
        await call().catch(() => undefined);
      } finally {
        restore();
      }
      ran = state.ran;
      if (ran) expect(await roleOf(MANAGER), `made an admin before read ${n}`).toBe("admin");
      else expect(n).toBeGreaterThan(1);
    }
  });
});

describe("a member change of several writes, where one of them fails", () => {
  const SECOND_ID = new mongoose.Types.ObjectId();

  beforeEach(async () => {
    await ServerModel.collection.insertOne({
      _id: SECOND_ID,
      name: "Creative",
      projectKey: KEY,
      identifier: "creative",
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 25566,
      memory: 2048,
      access: [access(ADMIN, ALL), access(ADMIN2, ALL), access(MANAGER, MANAGING), access(KEEPER, ["server.settings"])],
    });
  });

  /** Lets the `n`th write to a project or a server fail; `state.ran`: whether there was one. */
  function failingWrite(n: number) {
    const state = { calls: 0, ran: false };
    const restores = [ProjectModel, ServerModel].flatMap((model) =>
      ["updateOne", "updateMany", "findOneAndUpdate", "bulkWrite"].map((method) => {
        const target = model as unknown as Record<string, (...args: unknown[]) => unknown>;
        const original = target[method].bind(model);
        const spy = vi.spyOn(target, method).mockImplementation((...args: unknown[]) => {
          if (++state.calls !== n) return original(...args);
          state.ran = true;
          const query = original(...args) as { exec: (...a: unknown[]) => Promise<unknown> };
          query.exec = async () => {
            throw new Error("connection lost");
          };
          return query;
        });
        return () => spy.mockRestore();
      }),
    );
    return { state, restore: () => restores.forEach((restore) => restore()) };
  }

  const access2 = async (userId: string) => {
    const servers = await ServerModel.collection.find({ projectKey: KEY }).sort({ port: 1 }).toArray();
    return servers.map(
      (s) => (s.access as { userId: unknown; permissions: string[] }[]).find((a) => String(a.userId) === userId)?.permissions ?? [],
    );
  };
  const rights = async (userId: string) => ({ role: await roleOf(userId), servers: await access2(userId) });
  const members = () => ProjectModel.collection.findOne({ key: KEY }).then((p) => p!.members);
  const none = [[], []];

  const role = (userId: string, to: "admin" | "manager" | "viewer") => () =>
    actions.updateProjectMemberRoleAction({ projectKey: KEY, userId, role: to });
  const remove = (userId: string) => () => actions.removeProjectMemberAction({ projectKey: KEY, userId });

  it.each([
    ["an admin made a manager", ADMIN, role(ADMIN, "manager"), { role: "manager", servers: [MANAGING, MANAGING] }],
    ["an admin made a viewer", ADMIN, role(ADMIN, "viewer"), { role: "viewer", servers: none }],
    ["a manager made an admin", MANAGER, role(MANAGER, "admin"), { role: "admin", servers: [ALL, ALL] }],
    ["an admin removed", ADMIN, remove(ADMIN), { role: undefined, servers: none }],
  ])("leaves %s with nothing the change was to take, and the change can be made again", async (_who, userId, call, after) => {
    const project = await members();
    const servers = await ServerModel.collection.find({ projectKey: KEY }).toArray();
    const before = await rights(userId);
    await as(OWNER);

    let n = 1;
    for (let ran = true; ran; n++) {
      await ProjectModel.collection.updateOne({ key: KEY }, { $set: { members: project } });
      for (const s of servers) await ServerModel.collection.updateOne({ _id: s._id }, { $set: { access: s.access } });

      const { state, restore } = failingWrite(n);
      try {
        await call().catch(() => undefined);
      } finally {
        restore();
      }
      ran = state.ran;
      const then = await rights(userId);
      if (ran) {
        // Once the project says the new role (or none), none of the old one's permissions are left.
        if (then.role !== before.role) expect(then.role, `write ${n} failed`).toBe(after.role);
        then.servers.forEach((held, i) => {
          const most = then.role === before.role ? before.servers[i] : after.servers[i];
          expect(held.filter((p) => !most.includes(p)), `write ${n} failed`).toEqual([]);
        });
        // The same again finishes it (or finds it done).
        if (then.role !== undefined) expect(await call()).toBeUndefined();
      }
      expect(await rights(userId), `write ${n}`).toEqual(after);
    }
    expect(n).toBeGreaterThan(4);
  });

  it("adds someone with no more than their role, whichever write fails", async () => {
    await as(OWNER);
    for (let n = 1, ran = true; ran; n++) {
      await ProjectModel.collection.updateOne({ key: KEY }, { $pull: { members: { userId: new mongoose.Types.ObjectId(TARGET) } } } as never);
      await ServerModel.collection.updateMany({}, { $pull: { access: { userId: new mongoose.Types.ObjectId(TARGET) } } } as never);
      const { state, restore } = failingWrite(n);
      try {
        await actions.addProjectMemberAction({ projectKey: KEY, userId: TARGET, role: "manager" }).catch(() => undefined);
      } finally {
        restore();
      }
      ran = state.ran;
      const { role: now, servers } = await rights(TARGET);
      // Nobody has access by a role they were not given.
      if (now === undefined) expect(servers).toEqual(none);
      if (!ran) expect({ now, servers }).toEqual({ now: "manager", servers: [MANAGING, MANAGING] });
    }
  });

  it("makes two changes of one member one after the other: what is left is the last one's, whole", async () => {
    await as(OWNER);
    for (let round = 0; round < 10; round++) {
      await Promise.all([role(MANAGER, "admin")(), role(MANAGER, "viewer")(), role(MANAGER, "manager")()]);
      const { role: now, servers } = await rights(MANAGER);
      const whole = { admin: ALL, manager: MANAGING, viewer: [] as string[] }[now as "admin" | "manager" | "viewer"];
      expect(servers.map((s) => [...s].sort()), `round ${round}, ${now}`).toEqual([[...whole].sort(), [...whole].sort()]);
    }
  });
});

describe("a refused member change says why", () => {
  const add = (actor: string, userId: string, role: string) => () =>
    as(actor).then(() => actions.addProjectMemberAction({ projectKey: KEY, userId, role } as never));
  const change = (actor: string, userId: string, role: string) => () =>
    as(actor).then(() => actions.updateProjectMemberRoleAction({ projectKey: KEY, userId, role } as never));
  const remove = (actor: string, userId: string) => () =>
    as(actor).then(() => actions.removeProjectMemberAction({ projectKey: KEY, userId } as never));

  it.each([
    ["a viewer adding someone", add(VIEWER, TARGET, "viewer"), "MEMBERS_DENIED"],
    ["a manager removing someone", remove(MANAGER, VIEWER), "MEMBERS_DENIED"],
    ["an admin making an admin", add(ADMIN, TARGET, "admin"), "MEMBER_OWNER_ONLY"],
    ["an admin removing an admin", remove(ADMIN, ADMIN2), "MEMBER_OWNER_ONLY"],
    ["a role that is none", change(OWNER, VIEWER, "boss"), "UNKNOWN_MEMBER_ROLE"],
    ["a member added again", add(OWNER, VIEWER, "viewer"), "ALREADY_MEMBER"],
    ["an account there is none of", add(OWNER, NOBODY, "viewer"), "NO_SUCH_ACCOUNT"],
    ["a disabled account, not told apart from none", add(OWNER, DISABLED, "viewer"), "NO_SUCH_ACCOUNT"],
    ["someone who is not in it", remove(OWNER, TARGET), "NOT_A_MEMBER"],
  ])("%s", async (_what, call, refusal) => {
    await expectRefused(call, refusal);
  });

  it("but not to someone outside the project: the same as for one there is none of", async () => {
    const answer = async (projectKey: string) => {
      const { POST } = await import("@/app/api/projects/[key]/members/route");
      const response = await POST(
        await api(STRANGER, "POST", `/api/projects/${projectKey}/members`, { userId: TARGET, role: "viewer" }),
        params({ key: projectKey }),
      );
      return { status: response.status, body: JSON.stringify(await response.json()).replaceAll(projectKey, "KEY") };
    };
    expect(await answer(KEY)).toEqual(await answer("nope"));
  });
});

describe("someone with access to a server who is then added to the project", () => {
  const add = (actor: string, role: "manager" | "viewer") =>
    as(actor).then(() => actions.addProjectMemberAction({ projectKey: KEY, userId: KEEPER, role }));

  it.each([
    ["the owner", OWNER],
    ["an admin", ADMIN],
  ])("keeps what they had when %s adds them, and gets their role's beside it", async (_who, actor) => {
    expect(await add(actor, "manager")).toBeUndefined();

    expect(await roleOf(KEEPER)).toBe("manager");
    expect([...(await serverAccessOf(KEEPER))!].sort()).toEqual([...MANAGING, "server.settings"].sort());
  });

  it("keeps it as a viewer too", async () => {
    expect(await add(OWNER, "viewer")).toBeUndefined();

    expect(await roleOf(KEEPER)).toBe("viewer");
    expect(await serverAccessOf(KEEPER)).toContain("server.settings");
  });
});

// ---------------------------------------------------------------------------
// renameProjectAction, deleteProjectAction
// ---------------------------------------------------------------------------

describe("renameProjectAction", () => {
  const rename = (actor: string, name: unknown, projectKey: unknown = KEY) =>
    as(actor).then(() => actions.renameProjectAction({ projectKey, name } as never));

  it.each([
    ["someone outside the project", STRANGER],
    ["a viewer", VIEWER],
    ["a manager", MANAGER],
    ['a member of the old "member" role', LEGACY],
  ])("refuses %s", async (_who, actor) => {
    await expectRefused(() => rename(actor, "Taken"));
  });

  it.each([
    ["an empty name", "   "],
    ["a name longer than 64 characters", "x".repeat(65)],
    ["a name that is no text", { $set: { owner: STRANGER } }],
  ])("refuses %s", async (_what, name) => {
    await expectRefused(() => rename(OWNER, name));
  });

  it("refuses a project key that is a query", async () => {
    await expectRefused(() => rename(STRANGER, "Taken", { $ne: null }));
  });

  it.each([
    ["the owner", OWNER],
    ["an admin", ADMIN],
  ])("lets %s rename it", async (_who, actor) => {
    await rename(actor, "  Renamed  ");

    expect((await project()).name).toBe("Renamed");
  });
});

describe("deleteProjectAction", () => {
  const remove = (actor: string, projectKey: string) =>
    as(actor).then(() => actions.deleteProjectAction({ projectKey, confirmationName: "Guarded" }));
  const answerOf = (call: Promise<unknown>) =>
    call.then(
      () => "went through",
      (err: Error) => err.message,
    );

  it("tells someone outside the project no more than of one that does not exist", async () => {
    expect(await answerOf(remove(STRANGER, "no-such-project"))).toBe("Project not found");
    expect(await answerOf(remove(STRANGER, KEY))).toBe("Project not found");
  });

  it.each([
    ["an admin", ADMIN],
    ["a viewer", VIEWER],
  ])("tells %s of the project that it is its owner's to delete", async (_who, actor) => {
    expect(await answerOf(remove(actor, KEY))).toMatch(/Projektinhaber/);
  });

  it("still lets only the owner delete it", async () => {
    await expectRefused(() =>
      as(ADMIN).then(() => actions.deleteProjectAction({ projectKey: KEY, confirmationName: "Guarded" })),
    );
  });
});

// ---------------------------------------------------------------------------
// createProjectAction
// ---------------------------------------------------------------------------

describe("createProjectAction", () => {
  const create = (actor: string, key: string) =>
    as(actor).then(() => actions.createProjectAction({ key, name: `Project ${key}` }));

  it.each([
    ["who holds no right to", STRANGER],
    ["whose role grants it, but who is denied it themselves", DENIED],
  ])("refuses %s, in words the page says", async (_who, actor) => {
    await expectRefused(() => create(actor, "fresh"), "PROJECT_CREATE_DENIED");
    expect(await ProjectModel.exists({ key: "fresh" })).toBeNull();
  });

  it.each([
    ["project.create", CREATOR],
    ['the old name "projects.create", through a role', LEGACY_CREATOR],
    ["project.*, through a role", PRESET_ADMIN],
  ])("creates a project for who holds %s", async (_what, actor) => {
    await create(actor, "fresh");

    const created = await ProjectModel.findOne({ key: "fresh" }).lean();
    expect(created?.owner.toString()).toBe(actor);
  });

  it("keeps to the limit the permission names, and says it", async () => {
    await create(LIMITED, "first");
    expect(await ProjectModel.exists({ key: "first" })).not.toBeNull();

    await expectRefused(() => create(LIMITED, "second"), { refusal: "PROJECT_LIMIT", limit: 1 });
  });

  it.each([
    ["before it", -1000],
    ["after it, but saved first", 1000],
  ])("keeps to the limit when another create counted the projects at the same time, dated %s", async (_when, offset) => {
    // The other create counted none too, and saved its project first.
    const restore = meanwhile(ProjectModel, "create", () =>
      ProjectModel.collection.insertOne({
        name: "Parallel",
        key: "parallel",
        owner: new mongoose.Types.ObjectId(LIMITED),
        members: [],
        createdAt: new Date(Date.now() + offset),
        updatedAt: new Date(),
      }),
    );
    try {
      expect(await create(LIMITED, "second")).toMatchObject({ refusal: "PROJECT_LIMIT", limit: 1 });
    } finally {
      restore();
    }
    expect(await ProjectModel.countDocuments({ owner: LIMITED })).toBe(1);
    expect(await ProjectModel.exists({ key: "second" })).toBeNull();
  });

  it("reads a limit from a role under the old name as overridden by the user's own entry without one", async () => {
    await create(LEGACY_LIMITED, "first");
    await create(LEGACY_LIMITED, "second");
    expect(await ProjectModel.countDocuments({ owner: LEGACY_LIMITED })).toBe(2);
  });

  it("keeps to a limit on the user under the old name over a role's entry without one", async () => {
    await create(LIMITED_BY_OLD_NAME, "first");
    await expectRefused(() => create(LIMITED_BY_OLD_NAME, "second"), { refusal: "PROJECT_LIMIT", limit: 1 });
  });
});

// ---------------------------------------------------------------------------
// searchUsersAction
// ---------------------------------------------------------------------------

describe("searchUsersAction", () => {
  const search = (actor: string, q: unknown) => as(actor).then(() => actions.searchUsersAction({ q } as never));
  const names = (users: { username: string }[]) => users.map((u) => u.username).sort();

  it.each([
    ["someone who manages no project or server", STRANGER],
    ["a viewer", VIEWER],
    ["a manager", MANAGER],
  ])("finds no one for %s", async (_who, actor) => {
    expect(await search(actor, "target")).toEqual([]);
  });

  it.each([
    ["the owner", OWNER],
    ["an admin", ADMIN],
    ["who holds server.settings on a server", KEEPER],
  ])("finds enabled accounts by part of their name for %s, not the caller themselves", async (_who, actor) => {
    expect(names(await search(actor, "TARG"))).toEqual(["target"]);
    expect(names(await search(actor, "keep"))).toEqual(actor === KEEPER ? [] : ["keeper"]);
  });

  it("reads the query as text, not as a pattern", async () => {
    expect(await search(OWNER, ".*")).toEqual([]);
    expect(await search(OWNER, "(a+)+$")).toEqual([]);
    expect(names(await search(OWNER, "admin-"))).toEqual(["admin-one", "admin-two"]);
  });

  it("finds at most 10", async () => {
    expect(await search(OWNER, "bulk")).toHaveLength(10);
  });

  it("finds no one for a query that is no text", async () => {
    expect(await search(OWNER, { $ne: null })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The API routes keep the same rules
// ---------------------------------------------------------------------------

describe("PATCH /api/projects/[key] (rename)", () => {
  const patch = async (actor: string, name: unknown) => {
    const { PATCH } = await import("@/app/api/projects/[key]/route");
    return PATCH(await api(actor, "PATCH", `/api/projects/${KEY}`, { name }), params({ key: KEY }));
  };

  it.each([
    ["a viewer", VIEWER],
    ["a manager", MANAGER],
    ["someone outside the project", STRANGER],
  ])("refuses %s (403), and changes nothing", async (_who, actor) => {
    const before = await dbState();
    expect((await patch(actor, "Taken")).status).toBe(403);
    expect(await dbState()).toEqual(before);
  });

  it("refuses an empty name (400)", async () => {
    const before = await dbState();
    expect((await patch(OWNER, "")).status).toBe(400);
    expect(await dbState()).toEqual(before);
  });

  it("lets an admin rename it", async () => {
    expect((await patch(ADMIN, "Renamed")).status).toBe(200);
    expect((await project()).name).toBe("Renamed");
  });
});

describe("POST /api/projects/[key]/members", () => {
  const post = async (actor: string, body: unknown) => {
    const { POST } = await import("@/app/api/projects/[key]/members/route");
    return POST(await api(actor, "POST", `/api/projects/${KEY}/members`, body), params({ key: KEY }));
  };

  it.each([
    ["someone outside the project, adding themselves", STRANGER, { userId: STRANGER, role: "admin" }, 403],
    ["a manager", MANAGER, { userId: TARGET, role: "viewer" }, 403],
    ["an admin making someone an admin", ADMIN, { userId: TARGET, role: "admin" }, 403],
    ["the owner, with a role that is none", OWNER, { userId: TARGET, role: "owner" }, 400],
    ["the owner, adding a disabled account", OWNER, { userId: DISABLED, role: "viewer" }, 404],
  ])("refuses %s, and changes nothing", async (_who, actor, body, status) => {
    const before = await dbState();
    expect((await post(actor, body)).status).toBe(status);
    expect(await dbState()).toEqual(before);
  });

  it("lets an admin add a manager, as the project page does", async () => {
    expect((await post(ADMIN, { userId: TARGET, role: "manager" })).status).toBe(201);
    expect(await roleOf(TARGET)).toBe("manager");
  });
});

describe("DELETE /api/projects/[key]/members", () => {
  const del = async (actor: string, userId: string) => {
    const { DELETE } = await import("@/app/api/projects/[key]/members/route");
    return DELETE(await api(actor, "DELETE", `/api/projects/${KEY}/members`, { userId }), params({ key: KEY }));
  };

  it.each([
    ["a manager", MANAGER, VIEWER],
    ["an admin removing another admin", ADMIN, ADMIN2],
  ])("refuses %s (403), and changes nothing", async (_who, actor, target) => {
    const before = await dbState();
    expect((await del(actor, target)).status).toBe(403);
    expect(await dbState()).toEqual(before);
  });

  it("lets an admin remove a viewer, as the project page does", async () => {
    expect((await del(ADMIN, VIEWER)).status).toBe(204);
    expect(await roleOf(VIEWER)).toBeUndefined();
  });
});

describe("POST /api/projects (create)", () => {
  const post = async (actor: string, key: string) => {
    const { POST } = await import("@/app/api/projects/route");
    return POST(await api(actor, "POST", "/api/projects", { key, name: `Project ${key}` }), params({}));
  };

  it("refuses who holds no right to (403), and creates nothing", async () => {
    expect((await post(STRANGER, "fresh")).status).toBe(403);
    expect(await ProjectModel.exists({ key: "fresh" })).toBeNull();
  });

  it.each([
    ["project.create", CREATOR],
    ['the old name "projects.create", through a role', LEGACY_CREATOR],
    ["project.*, through a role", PRESET_ADMIN],
  ])("creates a project for who holds %s", async (_what, actor) => {
    expect((await post(actor, "fresh")).status).toBe(201);
    expect(await ProjectModel.exists({ key: "fresh" })).not.toBeNull();
  });
});

describe("GET /api/users/search", () => {
  const get = async (actor: string, q: string) => {
    const { GET } = await import("@/app/api/users/search/route");
    const res = await GET(await api(actor, "GET", `/api/users/search?q=${encodeURIComponent(q)}`), params({}));
    return (await res.json()) as { username: string }[];
  };

  it("finds no one for someone who manages no project or server", async () => {
    expect(await get(STRANGER, "target")).toEqual([]);
  });

  it("reads the query as text, not as a pattern", async () => {
    expect(await get(OWNER, ".*")).toEqual([]);
    expect((await get(OWNER, "targ")).map((u) => u.username)).toEqual(["target"]);
  });
});

describe("a project the caller is not in is not told apart from none", () => {
  const get = async (actor: string, key: string) => {
    const { GET } = await import("@/app/api/projects/[key]/route");
    return GET(await api(actor, "GET", `/api/projects/${key}`), params({ key }));
  };
  const del = async (actor: string, key: string) => {
    const { DELETE } = await import("@/app/api/projects/[key]/route");
    return DELETE(await api(actor, "DELETE", `/api/projects/${key}`, { confirmationName: "Guarded" }), params({ key }));
  };
  const logs = async (actor: string, key: string) => {
    const { GET } = await import("@/app/api/projects/[key]/logs/route");
    return GET(await api(actor, "GET", `/api/projects/${key}/logs`), params({ key }));
  };

  it.each([
    ["GET /api/projects/[key]", get],
    ["DELETE /api/projects/[key]", del],
    ["GET /api/projects/[key]/logs", logs],
  ])("%s: 404 for someone outside it, as for no project", async (_what, call) => {
    const before = await dbState();
    expect((await call(STRANGER, KEY)).status).toBe(404);
    expect((await call(STRANGER, "nope")).status).toBe(404);
    expect(await dbState()).toEqual(before);
  });

  it("DELETE /api/projects/[key]: 403 for a member who is not the owner", async () => {
    expect((await del(ADMIN, KEY)).status).toBe(403);
  });

  it("GET /api/projects/[key]: the project for a member", async () => {
    expect((await get(VIEWER, KEY)).status).toBe(200);
  });
});

describe("POST /api/projects at the limit", () => {
  it("answers 403 with the limit's code and the limit", async () => {
    const { POST } = await import("@/app/api/projects/route");
    const post = async (key: string) =>
      POST(await api(LIMITED, "POST", "/api/projects", { key, name: `Project ${key}` }), params({}));
    expect((await post("first")).status).toBe(201);

    const res = await post("second");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "PROJECT_LIMIT", limit: 1 });
  });
});
