import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { fakeHost } from "../nodes/harness/fake-host";

// The limits of hostname routing per project (issue #94): how many names one
// project may have on a host (the quota), and how long a name it gave up is
// held for it (the hold). Both are settings of the panel's.

const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const online = vi.hoisted(() => ({ ids: new Set<string>() }));

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => hosts.byId.get("local"),
    hostFor: (record: { host?: string | null } | null | undefined) =>
      hosts.byId.get(!record?.host ? "local" : record.host) ?? real.hostFor(record),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => online.ids.has(id),
}));
vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async () => ({})),
}));

let mongo: MongoMemoryServer;
let routing: typeof import("@/lib/routing/server-routing.service");
let limits: typeof import("@/lib/routing/route-limits");
let sync: typeof import("@/lib/routing/routes-sync");
let serverService: typeof import("@/lib/services/server.service");
let projectService: typeof import("@/lib/services/project.service");
let runnerSupport: typeof import("@/lib/nodes/runner-support");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let RouteHoldModel: typeof import("@/lib/db/models/route-hold").RouteHoldModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;

const actor = new mongoose.Types.ObjectId().toString();
const HOUR = 3600_000;
let counter = 0;
let local: ReturnType<typeof fakeHost>;

async function makeNode() {
  counter += 1;
  const node = await NodeModel.create({
    name: `node-${counter}`,
    state: "active",
    createdBy: actor,
    runnerProtocol: 3,
    playersDomain: `n${counter}.example.com`,
    address: `10.0.0.${counter}`,
  });
  const id = node._id.toString();
  hosts.byId.set(id, fakeHost(`node-${counter}`).host);
  online.ids.add(id);
  return id;
}

function input(identifier: string, extra: Record<string, unknown> = {}) {
  return {
    name: identifier,
    identifier,
    runtime: "minecraft" as const,
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 25570,
    memory: 1024,
    ...extra,
  };
}

/** A new server of `projectKey`, reached as `name` on the panel's machine (or `host`). */
function routed(projectKey: string, identifier: string, name: string, host?: string) {
  return serverService.createServer(projectKey, input(identifier, { route: { name }, ...(host ? { host } : {}) }), actor);
}

async function seed(projectKey: string, identifier: string, extra: Record<string, unknown> = {}) {
  counter += 1;
  return ServerModel.create({
    name: identifier,
    projectKey,
    identifier,
    folderKey: `local:${projectKey}-${identifier}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 30000 + counter,
    memory: 1024,
    status: "stopped",
    ...extra,
  });
}

async function refusal(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    return error as { statusCode: number; code?: string; message: string; limit?: number; until?: Date };
  }
  throw new Error("It was not refused");
}

const lastWish = () => local.routing.applied[local.routing.applied.length - 1];

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  RouteHoldModel = (await import("@/lib/db/models/route-hold")).RouteHoldModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  runnerSupport = await import("@/lib/nodes/runner-support");
  sync = await import("@/lib/routing/routes-sync");
  routing = await import("@/lib/routing/server-routing.service");
  limits = await import("@/lib/routing/route-limits");
  serverService = await import("@/lib/services/server.service");
  projectService = await import("@/lib/services/project.service");
  await ServerModel.syncIndexes();
  await NodeModel.syncIndexes();
  await RouteHoldModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
  await RouteHoldModel.deleteMany({});
  await SystemSettingsModel.deleteMany({});
  hosts.byId.clear();
  online.ids.clear();
  runnerSupport.forgetRunners();
  sync.forgetRoutes();
  delete process.env.AETHERA_LOCAL_HOST;
  local = fakeHost("local");
  hosts.byId.set("local", local.host);
  await SystemSettingsModel.create({ key: "system", playersDomain: "mc.example.com" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the settings", () => {
  it("are 20 names per project and host, and 24 hours of hold, when nothing is set", async () => {
    expect(await limits.getRouteLimits()).toEqual({ quota: 20, holdHours: 24 });
    await SystemSettingsModel.deleteMany({});
    expect(await limits.getRouteLimits()).toEqual({ quota: 20, holdHours: 24 });
  });

  it("stores a change, each on its own, and the next check uses it", async () => {
    expect(await limits.setRouteLimits({ quota: 3 })).toEqual({ quota: 3, holdHours: 24 });
    expect(await limits.setRouteLimits({ holdHours: 0 })).toEqual({ quota: 3, holdHours: 0 });
    expect(await limits.getRouteLimits()).toEqual({ quota: 3, holdHours: 0 });
    // The players' domain on the same record is untouched.
    expect((await SystemSettingsModel.findOne({ key: "system" }).lean())?.playersDomain).toBe("mc.example.com");
    expect(await limits.setRouteLimits({ quota: 0, holdHours: 720 })).toEqual({ quota: 0, holdHours: 720 });
    expect(await limits.setRouteLimits({ quota: 1000 })).toEqual({ quota: 1000, holdHours: 720 });
  });

  it("refuses negative, non-integer, absurdly large and other values that are no number (400 ROUTE_LIMIT_INVALID), and stores nothing", async () => {
    await limits.setRouteLimits({ quota: 5, holdHours: 6 });
    const bad: unknown[] = [
      { quota: -1 },
      { quota: 1.5 },
      { quota: 1001 },
      { quota: Number.MAX_SAFE_INTEGER },
      { quota: "3" },
      { quota: null },
      { quota: Number.NaN },
      { quota: Number.POSITIVE_INFINITY },
      { holdHours: -1 },
      { holdHours: 0.5 },
      { holdHours: 721 },
      { holdHours: 1e9 },
      { holdHours: "24" },
      { quota: 3, holdHours: -2 },
      {},
      { other: 1 },
      { quota: 3, other: 1 },
      null,
      [],
      "quota",
    ];
    for (const value of bad) {
      expect(await refusal(limits.setRouteLimits(value)), JSON.stringify(value)).toMatchObject({
        statusCode: 400,
        code: "ROUTE_LIMIT_INVALID",
      });
    }
    expect(await limits.getRouteLimits()).toEqual({ quota: 5, holdHours: 6 });
  });

  it("reads a stored value the panel would refuse as the default", async () => {
    await SystemSettingsModel.collection.updateOne({ key: "system" }, { $set: { routeQuota: -4, routeHoldHours: 1.5 } });
    expect(await limits.getRouteLimits()).toEqual({ quota: 20, holdHours: 24 });
  });
});

describe("the quota of names per project and host", () => {
  it("refuses a project's 21st name on a host (409 ROUTE_QUOTA, with the limit), and lets another project and another host be", async () => {
    await ServerModel.insertMany(
      Array.from({ length: 20 }, (_, i) => ({
        name: `s${i}`,
        projectKey: "proj",
        identifier: `s${i}`,
        folderKey: `local:proj-s${i}`,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "latest",
        port: 25565,
        memory: 512,
        status: "stopped",
        route: { name: `s${i}` },
        routeKey: `local:s${i}`,
      })),
    );
    const refused = await refusal(routed("proj", "extra", "extra"));
    expect(refused).toMatchObject({ statusCode: 409, code: "ROUTE_QUOTA", limit: 20 });
    expect(await ServerModel.countDocuments({ identifier: "extra" })).toBe(0);

    await routed("other", "extra", "extra");
    const node = await makeNode();
    await routed("proj", "there", "there", node);
  });

  it("is taken from the settings at each check: a lower one refuses, a higher one lets through", async () => {
    await limits.setRouteLimits({ quota: 1 });
    await routed("proj", "one", "one");
    expect(await refusal(routed("proj", "two", "two"))).toMatchObject({ code: "ROUTE_QUOTA", limit: 1 });
    await limits.setRouteLimits({ quota: 2 });
    await routed("proj", "two", "two");
  });

  it("with 0, lets no project route on the host", async () => {
    await limits.setRouteLimits({ quota: 0 });
    expect(await refusal(routed("proj", "one", "one"))).toMatchObject({ statusCode: 409, code: "ROUTE_QUOTA", limit: 0 });
    const plain = await seed("proj", "plain");
    expect(await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "plain" }, actor))).toMatchObject({
      code: "ROUTE_QUOTA",
    });
    expect(await ServerModel.countDocuments({ route: { $exists: true } })).toBe(0);
  });

  it("refuses a switch to a name and a rename to a new name at the quota; a rename back to a name the project holds passes", async () => {
    await limits.setRouteLimits({ quota: 2 });
    const a = await routed("proj", "a", "alpha");
    const plain = await seed("proj", "plain");
    // alpha, and hub (held once renamed): two names.
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "hub" }, actor);
    expect(await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "plain" }, actor))).toMatchObject({
      statusCode: 409,
      code: "ROUTE_QUOTA",
      limit: 2,
      held: 1,
      rename: false,
      holds: true,
    });
    // A rename says why (#94 B-M1): its old name would be held too, and held names count.
    expect(await refusal(routing.setServerRouting(String(a._id), { mode: "routed", name: "gamma" }, actor))).toMatchObject({
      code: "ROUTE_QUOTA",
      held: 1,
      rename: true,
    });
    expect((await ServerModel.findById(a._id).lean())?.route?.name).toBe("hub");
    // Its own held name is no new name.
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "alpha" }, actor);
    expect((await ServerModel.findById(a._id).lean())?.route?.name).toBe("alpha");
  });

  it("lets a rename at the quota pass when no hold is kept (the name count stays)", async () => {
    await limits.setRouteLimits({ quota: 1, holdHours: 0 });
    const a = await routed("proj", "a", "alpha");
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "beta" }, actor);
    expect((await ServerModel.findById(a._id).lean())?.route?.name).toBe("beta");
  });

  it("does not let a rename go over the quota with a hold time of 0 while the old name is still held from before (#94 S-M2)", async () => {
    await limits.setRouteLimits({ quota: 2 });
    const a = await routed("proj", "a", "alpha");
    // Away and back: alpha is held for the project (and in use again), beta is held.
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "beta" }, actor);
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "alpha" }, actor);
    await limits.setRouteLimits({ holdHours: 0 });
    // Renaming away from alpha frees nothing: its hold of before stays.
    expect(await refusal(routing.setServerRouting(String(a._id), { mode: "routed", name: "gamma" }, actor))).toMatchObject({
      code: "ROUTE_QUOTA",
      limit: 2,
      holds: false,
    });
    expect((await ServerModel.findById(a._id).lean())?.route?.name).toBe("alpha");
    expect((await routing.projectRouteNames("local", "proj")).size).toBe(2);
  });

  // With a hold time of 0 a name given up is not held: its place is free at once (#116 review round 2, M2).
  it("says, at the quota with a hold time of 0, that no name is held, and a name given up frees its place at once", async () => {
    await limits.setRouteLimits({ quota: 1, holdHours: 0 });
    const a = await routed("proj", "a", "alpha");
    const plain = await seed("proj", "plain");
    expect(await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "beta" }, actor))).toMatchObject({
      code: "ROUTE_QUOTA",
      limit: 1,
      held: 0,
      holds: false,
    });
    await routing.setServerRouting(String(a._id), { mode: "port", port: 25592 }, actor);
    await routing.setServerRouting(plain.id, { mode: "routed", name: "beta" }, actor);
    expect((await ServerModel.findById(plain.id).lean())?.route?.name).toBe("beta");
  });

  it("lets a project at its quota always take back a name held for it: by a new server, a switch or a rename", async () => {
    await limits.setRouteLimits({ quota: 2 });
    const a = await routed("proj", "a", "alpha");
    const b = await routed("proj", "b", "beta");
    await routing.setServerRouting(String(b._id), { mode: "port", port: 25591 }, actor);
    // alpha in use, beta held: at the quota.
    expect(await refusal(routed("proj", "c", "gamma"))).toMatchObject({ code: "ROUTE_QUOTA" });
    await routing.setServerRouting(String(b._id), { mode: "routed", name: "beta" }, actor);
    await routing.setServerRouting(String(b._id), { mode: "port", port: 25591 }, actor);
    expect((await routed("proj", "c", "beta")).route?.name).toBe("beta");
    await serverService.deleteServer(String(a._id), actor);
    const c = await ServerModel.findOne({ identifier: "c" });
    await routing.setServerRouting(c!.id, { mode: "routed", name: "alpha" }, actor);
    expect((await ServerModel.findById(c!.id).lean())?.route?.name).toBe("alpha");
  });

  it("leaves the names of a project already above the quota: they keep routing, and only a new name is refused", async () => {
    const servers = await Promise.all(["a", "b", "c", "d"].map((n) => routed("proj", n, n)));
    await limits.setRouteLimits({ quota: 2 });
    await sync.syncRoutes("local", { force: true });
    expect(lastWish().routes.map((r) => r.name)).toEqual(["a", "b", "c", "d"]);
    // Back to its own port, and back to its name (held for the project): both pass.
    await routing.setServerRouting(String(servers[0]._id), { mode: "port", port: 25590 }, actor);
    await routing.setServerRouting(String(servers[0]._id), { mode: "routed", name: "a" }, actor);
    expect(await refusal(routed("proj", "e", "e"))).toMatchObject({ code: "ROUTE_QUOTA", limit: 2 });
    expect(lastWish().routes.map((r) => r.name)).toEqual(["a", "b", "c", "d"]);
  });

  it("lets only one of two creates at the last place pass at once", async () => {
    await limits.setRouteLimits({ quota: 2 });
    await routed("proj", "first", "first");
    const results = await Promise.allSettled([routed("proj", "one", "one"), routed("proj", "two", "two")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ statusCode: 409, code: "ROUTE_QUOTA" });
    expect(await ServerModel.countDocuments({ projectKey: "proj", route: { $exists: true } })).toBe(2);
  });

  it("lets only one of a create and a switch at the last place pass at once", async () => {
    await limits.setRouteLimits({ quota: 1 });
    const plain = await seed("proj", "plain");
    const results = await Promise.allSettled([
      routed("proj", "one", "one"),
      routing.setServerRouting(plain.id, { mode: "routed", name: "plain" }, actor),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "ROUTE_QUOTA" });
    expect(await ServerModel.countDocuments({ projectKey: "proj", route: { $exists: true } })).toBe(1);
  });
});

describe("the hold of a name given up", () => {
  it("holds a renamed server's old name for its project: another project gets 409 ROUTE_NAME_HELD with until when; the project itself may take it", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z"), toFake: ["Date"] });
    const a = await routed("alpha", "a", "lobby");
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "hub" }, actor);

    const refused = await refusal(routed("beta", "b", "lobby"));
    expect(refused).toMatchObject({ statusCode: 409, code: "ROUTE_NAME_HELD" });
    expect(refused.until).toEqual(new Date("2026-12-15T12:00:00Z"));
    expect(refused.message).toContain("2026-12-15T12:00:00.000Z");
    expect(await routing.isRouteNameFree("local", "lobby", undefined, "beta")).toBe(false);
    expect(await routing.isRouteNameFree("local", "lobby", undefined, "alpha")).toBe(true);
    const plain = await seed("beta", "plain");
    expect((await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "lobby" }, actor))).code).toBe("ROUTE_NAME_HELD");
    const other = await routed("beta", "o", "other");
    expect((await refusal(routing.setServerRouting(String(other._id), { mode: "routed", name: "lobby" }, actor))).code).toBe(
      "ROUTE_NAME_HELD",
    );

    // The project that gave it up takes it again with a new server.
    const again = await routed("alpha", "again", "lobby");
    expect(again.route?.name).toBe("lobby");
  });

  it("holds the name of a deleted server and of one switched back to its own port", async () => {
    const deleted = await routed("alpha", "a", "lobby");
    const switched = await routed("alpha", "b", "arena");
    await serverService.deleteServer(String(deleted._id), actor);
    await routing.setServerRouting(String(switched._id), { mode: "port", port: 25590 }, actor);

    for (const name of ["lobby", "arena"]) {
      expect((await refusal(routed("beta", `x-${name}`, name))).code, name).toBe("ROUTE_NAME_HELD");
      expect(await RouteHoldModel.findOne({ host: "local", name }).lean(), name).toMatchObject({ projectKey: "alpha" });
    }
    // Back to its name: its own.
    await routing.setServerRouting(String(switched._id), { mode: "routed", name: "arena" }, actor);
  });

  it("is kept in the database, so a restart of the panel keeps it", async () => {
    const a = await routed("alpha", "a", "lobby");
    await serverService.deleteServer(String(a._id), actor);
    const stored = await RouteHoldModel.find({}).lean();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ host: "local", name: "lobby", projectKey: "alpha" });
    expect(stored[0].until.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
  });

  it("ends after the hold time: then any project may take the name", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z"), toFake: ["Date"] });
    await limits.setRouteLimits({ holdHours: 2 });
    const a = await routed("alpha", "a", "lobby");
    await serverService.deleteServer(String(a._id), actor);
    vi.setSystemTime(new Date("2026-12-14T13:59:59Z"));
    expect((await refusal(routed("beta", "b", "lobby"))).code).toBe("ROUTE_NAME_HELD");
    vi.setSystemTime(new Date("2026-12-14T14:00:01Z"));
    expect((await routed("beta", "b", "lobby")).route?.name).toBe("lobby");
    // Taken: given up again, it is held for its new project.
    const b = await ServerModel.findOne({ identifier: "b" });
    await serverService.deleteServer(b!.id, actor);
    expect(await RouteHoldModel.findOne({ host: "local", name: "lobby" }).lean()).toMatchObject({ projectKey: "beta" });
    expect((await refusal(routed("alpha", "c", "lobby"))).code).toBe("ROUTE_NAME_HELD");
  });

  it("is not kept with a hold time of 0: the name is free at once", async () => {
    await limits.setRouteLimits({ holdHours: 0 });
    const a = await routed("alpha", "a", "lobby");
    await routing.setServerRouting(String(a._id), { mode: "routed", name: "hub" }, actor);
    expect(await RouteHoldModel.countDocuments({})).toBe(0);
    expect((await routed("beta", "b", "lobby")).route?.name).toBe("lobby");
  });

  it("is only on the host the name was given up on", async () => {
    const node = await makeNode();
    const a = await routed("alpha", "a", "lobby");
    await serverService.deleteServer(String(a._id), actor);
    expect((await routed("beta", "b", "lobby", node)).route?.name).toBe("lobby");
  });

  it("counts against the project's quota while it lasts", async () => {
    await limits.setRouteLimits({ quota: 2 });
    const a = await routed("alpha", "a", "lobby");
    await serverService.deleteServer(String(a._id), actor);
    await routed("alpha", "b", "hub");
    expect(await refusal(routed("alpha", "c", "arena"))).toMatchObject({ code: "ROUTE_QUOTA", limit: 2 });
    // The held name itself is no new name.
    expect((await routed("alpha", "c", "lobby")).route?.name).toBe("lobby");
  });

  it("outlives its project: a deleted project's names stay held for no project until the hold ends, also against a new project of that key (#94 S-I2)", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z"), toFake: ["Date"] });
    await ProjectModel.deleteMany({});
    const alpha = await ProjectModel.create({ name: "Alpha", key: "alpha", owner: actor, members: [] });
    const a = await routed("alpha", "a", "lobby");
    const g = await routed("gamma", "g", "arena");
    await serverService.deleteServer(String(a._id), actor);
    await serverService.deleteServer(String(g._id), actor);

    await projectService.deleteProject("alpha", "Alpha");

    expect(await RouteHoldModel.findOne({ name: "lobby" }).lean()).toMatchObject({
      host: "local",
      projectKey: `#deleted:${alpha._id}`,
      until: new Date("2026-12-15T12:00:00Z"),
    });
    expect(await RouteHoldModel.findOne({ name: "arena" }).lean()).toMatchObject({ projectKey: "gamma" });
    // Its players may still type it: no other project gets it…
    expect(await refusal(routed("beta", "b", "lobby"))).toMatchObject({ statusCode: 409, code: "ROUTE_NAME_HELD" });
    // …nor a new project that takes the free key.
    await ProjectModel.create({ name: "Alpha again", key: "alpha", owner: actor, members: [] });
    expect(await refusal(routed("alpha", "a2", "lobby"))).toMatchObject({ statusCode: 409, code: "ROUTE_NAME_HELD" });
    expect(await routing.isRouteNameFree("local", "lobby", undefined, "alpha")).toBe(false);
    // It counts against no project's quota.
    await limits.setRouteLimits({ quota: 1 });
    expect((await routed("alpha", "a3", "hub")).route?.name).toBe("hub");
    // Once the hold ends, the name is free.
    vi.setSystemTime(new Date("2026-12-15T12:00:01Z"));
    await limits.setRouteLimits({ quota: 20 });
    expect((await routed("beta", "b", "lobby")).route?.name).toBe("lobby");
    await ProjectModel.deleteMany({});
  });

  it("holds the name the server has as its record goes, also one it was renamed to while its container was removed (#94 S-M1)", async () => {
    const a = await seed("alpha", "a", { route: { name: "lobby" }, routeKey: "local:lobby", port: 25565, containerId: "c-alpha" });
    const containers = local.host.containers as unknown as { remove: (...args: unknown[]) => Promise<unknown> };
    const remove = containers.remove;
    // A member renames the server while another one's delete removes its container.
    containers.remove = async (...args: unknown[]) => {
      await routing.setServerRouting(a.id, { mode: "routed", name: "hub" }, actor);
      return remove.apply(containers, args);
    };
    try {
      await serverService.deleteServer(a.id, actor);
    } finally {
      containers.remove = remove;
    }
    expect(await ServerModel.findById(a.id)).toBeNull();
    for (const name of ["lobby", "hub"]) {
      expect(await refusal(routed("beta", `x-${name}`, name)), name).toMatchObject({ code: "ROUTE_NAME_HELD" });
      expect(await RouteHoldModel.findOne({ host: "local", name }).lean(), name).toMatchObject({ projectKey: "alpha" });
    }
  });

  it("never takes over a hold another project has: a name given up twice is held for the first", async () => {
    // A server of beta that has the name although alpha holds it (a record from before the hold).
    await RouteHoldModel.create({ host: "local", name: "lobby", projectKey: "alpha", until: new Date(Date.now() + HOUR) });
    const b = await seed("beta", "b", { route: { name: "lobby" }, routeKey: "local:lobby", port: 25565 });
    await serverService.deleteServer(b.id, actor);
    expect(await RouteHoldModel.find({}).lean()).toEqual([expect.objectContaining({ projectKey: "alpha" })]);
  });
});
