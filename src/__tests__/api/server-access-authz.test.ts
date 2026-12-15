import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { landing } from "../helpers/landing";

// Who may change a server's access list (the server's Access tab, the
// per-server switches of the project's members). It takes server.settings on
// the server (or owning its project), and a holder of it who is not the
// owner hands out no more than they hold themselves:
//
// - only the permissions a server knows, and of them only those the caller holds;
// - not to or from someone who holds more on the server than the caller;
// - not to or from the project's owner or its admins: those are the owner's;
// - a new entry is for an existing, enabled account;
// - an id is the one id it is, in capitals too;
// - a change goes through only while the entries checked are as they were.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The access list is all these actions touch: the services that run servers stay out.
vi.mock("@/lib/services/server.service", () => ({}));
vi.mock("@/lib/services/blueprint.service", () => ({}));

const jar = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  // `own`: the token of who sends a request while others send theirs.
  return { token: "", own: new AsyncLocalStorage<string>() };
});
vi.mock("next/headers", () => ({
  cookies: async () => {
    const token = jar.own.getStore() ?? jar.token;
    return { get: (name: string) => (name === "access_token" && token ? { value: token } : undefined) };
  },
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

/**
 * The action is refused, and the list is as it was: it throws, or answers
 * with a refusal (with `refusal`, that one: the code its page says in words).
 */
async function expectRefused(call: () => Promise<unknown>, refusal?: string) {
  const before = await accessList();
  const outcome = await call().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  if ("value" in outcome) expect(outcome.value).toMatchObject({ refusal: refusal ?? expect.any(String) });
  else expect(refusal, `threw ${String(outcome.error)}`).toBeUndefined();
  expect(await accessList()).toEqual(before);
}

/**
 * Lets `change` land just before the first write to the server is sent, as a
 * request at the same time would (the query stays a query).
 */
function meanwhile(change: () => Promise<unknown>) {
  const target = ServerModel as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = target.updateOne.bind(ServerModel);
  let ran = false;
  const spy = vi.spyOn(target, "updateOne").mockImplementation((...args: unknown[]) => {
    if (ran) return original(...args);
    ran = true;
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

/** Sets someone's permissions on the server in the database, as the owner at the same time would. */
const setPermissions = (userId: string, permissions: string[]) =>
  ServerModel.collection.updateOne(
    { _id: SERVER_ID, "access.userId": new mongoose.Types.ObjectId(userId) },
    { $set: { "access.$.permissions": permissions } },
  );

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

describe("what the page says of a refusal", () => {
  it.each([
    ["changing an admin", () => update(KEEPER, ADMIN, ["server.console"]), "ACCESS_OWNER_ONLY"],
    ["changing who holds more", () => update(KEEPER, MANAGER, ["server.console"]), "ACCESS_HOLDS_MORE"],
    ["giving what they do not hold", () => grant(KEEPER, TARGET, ["server.files"]), "ACCESS_NOT_HELD"],
  ])("a holder of server.settings %s: its code", async (_what, call, refusal) => {
    await expectRefused(call, refusal);
  });
});

describe("an id in capitals is the one id it is", () => {
  it.each([
    ["removing an admin", () => remove(KEEPER, ADMIN.toUpperCase())],
    ["removing who holds more", () => remove(KEEPER, MANAGER.toUpperCase())],
    ["changing who holds more", () => update(KEEPER, MANAGER.toUpperCase(), ["server.console"])],
    ["giving someone who has an entry a second one", () => grant(OWNER, PLAIN.toUpperCase(), ["server.start"])],
  ])("refuses a holder of server.settings (or the owner) %s by it", async (_what, call) => {
    await expectRefused(call);
  });

  it("lets the owner change someone named by it", async () => {
    await update(OWNER, MANAGER.toUpperCase(), ["server.console"]);
    expect(await permissionsOf(MANAGER)).toEqual(["server.console"]);
  });
});

describe("a change goes through only to what was checked", () => {
  it("refuses changing someone given more than the caller holds meanwhile", async () => {
    const restore = meanwhile(() => setPermissions(PLAIN, ["server.console", "server.files"]));
    try {
      expect(await update(KEEPER, PLAIN, ["server.settings"])).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await permissionsOf(PLAIN)).toEqual(["server.console", "server.files"]);
  });

  it("refuses removing someone given more than the caller holds meanwhile", async () => {
    const restore = meanwhile(() => setPermissions(PLAIN, ALL));
    try {
      expect(await remove(KEEPER, PLAIN)).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await permissionsOf(PLAIN)).toEqual(ALL);
  });

  it("refuses who lost server.settings meanwhile", async () => {
    const restore = meanwhile(() => setPermissions(KEEPER, ["server.console"]));
    try {
      expect(await grant(KEEPER, TARGET, ["server.console"])).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await permissionsOf(TARGET)).toBeUndefined();
  });
});

// Whose access it is to change depends on the project (its admins' is the
// owner's), and the write asks only the server: so a change of the project's
// members waits for it.
describe("someone the owner makes an admin between the check and the write", () => {
  it.each([
    ["is not lowered", MANAGER, () => update(ADMIN, MANAGER, ["server.console"])],
    ["keeps their access", MANAGER, () => remove(ADMIN, MANAGER)],
    ["is not given less", VIEWER, () => grant(ADMIN, VIEWER, ["server.console"])],
  ])("%s by another admin", async (_what, target, call) => {
    const { updateMemberRole } = await import("@/lib/services/project.service");
    const { hold, landed } = landing(`members:${KEY}`, () => updateMemberRole(KEY, target, "admin"));
    const restore = meanwhile(hold);
    try {
      await call();
      await landed();
    } finally {
      restore();
    }
    expect([...(await permissionsOf(target))!].sort()).toEqual([...ALL].sort());
  });
});

describe("the owner's change goes through whatever the one it is about sends meanwhile", () => {
  const BOTH = ["server.settings", "server.console"];

  it.each([
    ["removes", () => remove(OWNER, KEEPER), undefined],
    ["changes", () => update(OWNER, KEEPER, ["server.console"]), ["server.console"]],
  ])("%s someone who re-sent their own permissions in another order", async (_what, call, after) => {
    const restore = meanwhile(() => setPermissions(KEEPER, [...BOTH].reverse()));
    try {
      expect(await call()).toBeUndefined();
    } finally {
      restore();
    }
    expect(await permissionsOf(KEEPER)).toEqual(after);
  });

  it("refuses changing someone removed meanwhile: there is nothing to change", async () => {
    const restore = meanwhile(() => ServerModel.collection.updateOne({ _id: SERVER_ID }, { $set: { access: [] } }));
    try {
      expect(await update(OWNER, KEEPER, ALL)).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await permissionsOf(KEEPER)).toBeUndefined();
  });

  it("changes and then removes someone who re-sends their own permissions all the while, every time", async () => {
    const tokens = {
      owner: (await signAccessToken(OWNER, [])).token,
      keeper: (await signAccessToken(KEEPER, [])).token,
    };
    const answers: unknown[] = [];
    let sent = 0;
    for (let round = 0; round < 8; round++) {
      await ServerModel.collection.updateOne({ _id: SERVER_ID }, { $set: { access: [access(KEEPER, BOTH)] } });
      let over = false;
      const senders = Array.from({ length: 4 }, () =>
        jar.own.run(tokens.keeper, async () => {
          while (!over) {
            const permissions = sent++ % 2 ? BOTH : [...BOTH].reverse();
            await actions
              .updateServerAccessAction({ serverId: SID, userId: KEEPER, permissions })
              .catch(() => undefined);
          }
        }),
      );
      await jar.own.run(tokens.owner, async () => {
        for (let i = 0; i < 10; i++) {
          answers.push(await actions.updateServerAccessAction({ serverId: SID, userId: KEEPER, permissions: BOTH }));
        }
        answers.push(await actions.removeServerMemberAction({ serverId: SID, userId: KEEPER }));
      });
      // Those on their way when it landed still arrive.
      await new Promise((r) => setTimeout(r, 5));
      over = true;
      await Promise.all(senders);
      expect(await permissionsOf(KEEPER), `round ${round}`).toBeUndefined();
    }
    expect(answers).toEqual(Array(88).fill(undefined));
  });
});

// Someone with server.settings may set their own permissions to what they hold
// already, as often as they like. A check that goes by the list as it was read
// would refuse every change of it meanwhile.
describe("who is not the owner is not held off either, by someone who re-sends their own permissions", () => {
  const BOTH = ["server.settings", "server.console"];
  const again = () => setPermissions(KEEPER, [...BOTH].reverse());

  it.each([
    ["removes them", () => remove(ADMIN, KEEPER), undefined],
    ["changes them", () => update(ADMIN, KEEPER, ["server.console"]), ["server.console"]],
  ])("%s, whatever order they come in meanwhile", async (_what, call, after) => {
    const restore = meanwhile(again);
    try {
      expect(await call()).toBeUndefined();
    } finally {
      restore();
    }
    expect(await permissionsOf(KEEPER)).toEqual(after);
  });

  it("changes someone who takes something off themselves meanwhile", async () => {
    const restore = meanwhile(() => setPermissions(KEEPER, ["server.settings"]));
    try {
      expect(await update(ADMIN, KEEPER, ["server.console"])).toBeUndefined();
    } finally {
      restore();
    }
    expect(await permissionsOf(KEEPER)).toEqual(["server.console"]);
  });

  it("gives what they hold while their own list changes its order", async () => {
    const restore = meanwhile(again);
    try {
      expect(await grant(KEEPER, TARGET, ["server.console"])).toBeUndefined();
    } finally {
      restore();
    }
    expect(await permissionsOf(TARGET)).toEqual(["server.console"]);
  });

  it("is refused once they lost something they were to give, though not server.settings", async () => {
    const restore = meanwhile(() => setPermissions(KEEPER, ["server.settings"]));
    try {
      expect(await grant(KEEPER, TARGET, ["server.console"])).toMatchObject({ refusal: "CHANGED_MEANWHILE" });
    } finally {
      restore();
    }
    expect(await permissionsOf(TARGET)).toBeUndefined();
  });
});
