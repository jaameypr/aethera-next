import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { fakeHost } from "../nodes/harness/fake-host";

// Servers reached by name: created routed, switched either way while stopped,
// renamed at any state, deleted. One name per host, at most ROUTES_MAX routes.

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
let address: typeof import("@/lib/routing/address");
let sync: typeof import("@/lib/routing/routes-sync");
let serverService: typeof import("@/lib/services/server.service");
let runnerSupport: typeof import("@/lib/nodes/runner-support");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;

const actor = new mongoose.Types.ObjectId().toString();
let counter = 0;
let local: ReturnType<typeof fakeHost>;
const remote = new Map<string, ReturnType<typeof fakeHost>>();

async function makeNode(extra: Record<string, unknown> = {}) {
  counter += 1;
  const node = await NodeModel.create({
    name: `node-${counter}`,
    state: "active",
    createdBy: actor,
    runnerProtocol: 3,
    playersDomain: `n${counter}.example.com`,
    address: `10.0.0.${counter}`,
    ...extra,
  });
  const id = node._id.toString();
  const host = fakeHost(`node-${counter}`);
  remote.set(id, host);
  hosts.byId.set(id, host.host);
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

async function seed(identifier: string, extra: Record<string, unknown> = {}) {
  counter += 1;
  return ServerModel.create({
    name: identifier,
    projectKey: "proj",
    identifier,
    folderKey: `local:proj-${identifier}`,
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
    return error as { statusCode: number; code?: string; message: string };
  }
  throw new Error("It was not refused");
}

const lastWish = (host = local) => host.routing.applied[host.routing.applied.length - 1];

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  runnerSupport = await import("@/lib/nodes/runner-support");
  sync = await import("@/lib/routing/routes-sync");
  routing = await import("@/lib/routing/server-routing.service");
  address = await import("@/lib/routing/address");
  serverService = await import("@/lib/services/server.service");
  await ServerModel.syncIndexes();
  await NodeModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
  await SystemSettingsModel.deleteMany({});
  // A name a test gave up stays held for its project (#94): each test starts with none.
  await (await import("@/lib/db/models/route-hold")).RouteHoldModel.deleteMany({});
  hosts.byId.clear();
  remote.clear();
  online.ids.clear();
  runnerSupport.forgetRunners();
  sync.forgetRoutes();
  delete process.env.AETHERA_LOCAL_HOST;
  local = fakeHost("local");
  hosts.byId.set("local", local.host);
  await SystemSettingsModel.create({ key: "system", playersDomain: "mc.example.com" });
});

describe("a server reached by name", () => {
  it("after create routed, switch to port, switch back, rename and delete, the host's wish holds the one route or none", async () => {
    const created = await serverService.createServer("proj", input("alpha", { route: { name: "Alpha" } }), actor);
    const id = String(created._id);
    expect(created).toMatchObject({ port: 25565, route: { name: "alpha" }, routeKey: "local:alpha" });
    expect(lastWish().routes).toEqual([{ name: "alpha", server: { id, projectKey: "proj", identifier: "alpha" } }]);

    const toPort = await routing.setServerRouting(id, { mode: "port", port: 25580 }, actor);
    expect(toPort).toEqual({ route: null, port: 25580, address: null });
    expect(lastWish().routes).toEqual([]);
    const stored = await ServerModel.findById(id).lean();
    expect(stored?.route).toBeUndefined();
    expect(stored?.routeKey).toBeUndefined();
    expect(stored?.configRevision).toBe(1);

    const back = await routing.setServerRouting(id, { mode: "routed", name: "alpha" }, actor);
    expect(back).toEqual({ route: { name: "alpha" }, port: 25565, address: "alpha.mc.example.com" });
    expect(lastWish().routes).toHaveLength(1);
    expect((await ServerModel.findById(id).lean())?.configRevision).toBe(2);

    await routing.setServerRouting(id, { mode: "routed", name: "beta" }, actor);
    expect(lastWish().routes.map((r) => r.name)).toEqual(["beta"]);
    expect((await ServerModel.findById(id).lean())?.configRevision).toBe(2);

    await serverService.deleteServer(id, actor);
    expect(lastWish().routes).toEqual([]);
  });

  it("reserves no game port while reached by name, never the router's, and reserves the port it switches back to", async () => {
    const created = await serverService.createServer(
      "proj",
      input("alpha", { route: { name: "alpha" }, rconPort: 25610 }),
      actor,
    );
    const id = String(created._id);
    const keys = async () => [...((await ServerModel.findById(id).lean())?.portKeys ?? [])].sort();
    expect(await keys()).toEqual(["local:25610/tcp"]);

    await routing.setServerRouting(id, { mode: "port", port: 25580 }, actor);
    expect(await keys()).toEqual(["local:25580/tcp", "local:25610/tcp"]);
    // Another server cannot have it now, nor the RCON port.
    expect(
      (await refusal(serverService.createServer("proj", input("beta", { port: 25580 }), actor))).code,
    ).toBe("PORT_IN_USE");

    await routing.setServerRouting(id, { mode: "routed", name: "alpha" }, actor);
    expect(await keys()).toEqual(["local:25610/tcp"]);
    // Its old game port is free again.
    await serverService.createServer("proj", input("beta", { port: 25580 }), actor);
  });

  it("stores 'Survival' as survival, and refuses survival again on the host for another project (409)", async () => {
    const first = await serverService.createServer("proj", input("one", { route: { name: " Survival " } }), actor);
    expect(first.route?.name).toBe("survival");
    const clash = await refusal(serverService.createServer("other", input("two", { route: { name: "survival" } }), actor));
    expect(clash).toMatchObject({ statusCode: 409, code: "ROUTE_NAME_TAKEN" });
    expect(await ServerModel.countDocuments({})).toBe(1);
    for (const bad of ["", "a b", "-x", "x-", "a.b", "x".repeat(64), "xn--80ak6aa92e", 7]) {
      expect(await refusal(serverService.createServer("proj", input("three", { route: { name: bad } }), actor))).toMatchObject({
        statusCode: 400,
        code: "ROUTE_NAME_INVALID",
      });
    }
  });

  it("takes the same name on two hosts", async () => {
    const node = await makeNode();
    await serverService.createServer("proj", input("one", { route: { name: "survival" } }), actor);
    const there = await serverService.createServer("proj", input("two", { route: { name: "survival" }, host: node }), actor);
    expect(there.routeKey).toBe(`${node}:survival`);
    expect(lastWish(remote.get(node)!).routes).toHaveLength(1);
  });

  it("lets one of two creates with the same name at once win", async () => {
    const results = await Promise.allSettled([
      serverService.createServer("proj", input("one", { route: { name: "race" } }), actor),
      serverService.createServer("proj", input("two", { route: { name: "race" } }), actor),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ statusCode: 409, code: "ROUTE_NAME_TAKEN" });
    expect(await ServerModel.countDocuments({ routeKey: "local:race" })).toBe(1);
  });

  it("counts a moving server's name on its target", async () => {
    const node = await makeNode();
    await seed("mover", { route: { name: "traveller" }, routeKey: "local:traveller", move: { id: new mongoose.Types.ObjectId(), to: node, since: new Date() } });
    expect(await routing.isRouteNameFree(node, "traveller")).toBe(false);
    expect(await routing.isRouteNameFree(node, "traveller", (await ServerModel.findOne({ identifier: "mover" }))!.id)).toBe(true);
    expect(await routing.isRouteNameFree(node, "other")).toBe(true);
    // The name it gets there, when not its own.
    await ServerModel.updateOne({ identifier: "mover" }, { $set: { "move.routeName": "renamed" } });
    expect(await routing.isRouteNameFree(node, "traveller")).toBe(true);
    expect(await routing.isRouteNameFree(node, "renamed")).toBe(false);
    expect((await refusal(routing.assertRouteNameFree(node, "renamed"))).code).toBe("ROUTE_NAME_TAKEN");
  });

  it("keeps no name or route's place on a host a moving server gets a port of its own on (M2)", async () => {
    const node = await makeNode();
    // Reached by name here, and given a port there (a host without a domain), or going back to its own port.
    await seed("mover", {
      route: { name: "traveller" },
      routeKey: "local:traveller",
      move: { id: new mongoose.Types.ObjectId(), to: node, since: new Date(), port: 27000 },
    });
    expect(await routing.isRouteNameFree(node, "traveller")).toBe(true);
    expect(await routing.routesHeld(node)).toBe(0);
    // On its own host it still has both.
    expect(await routing.isRouteNameFree("local", "traveller")).toBe(false);
    expect(await routing.routesHeld("local")).toBe(1);
  });

  it("refuses a switch of a running server, and renames a running one with one apply", async () => {
    const running = await seed("run", { status: "running" });
    expect(await refusal(routing.setServerRouting(running.id, { mode: "routed", name: "run" }, actor))).toMatchObject({
      statusCode: 409,
      code: "SERVER_RUNNING",
    });
    const restoring = await seed("rest", { restoringSince: new Date() });
    expect((await refusal(routing.setServerRouting(restoring.id, { mode: "routed", name: "rest" }, actor))).code).toBe(
      "SERVER_RUNNING",
    );
    const routed = await seed("live", { status: "running", route: { name: "live" }, routeKey: "local:live", port: 25565 });
    expect((await refusal(routing.setServerRouting(routed.id, { mode: "port", port: 25590 }, actor))).code).toBe("SERVER_RUNNING");

    const before = local.routing.applied.length;
    await routing.setServerRouting(routed.id, { mode: "routed", name: "renamed" }, actor);
    expect(local.routing.applied.length).toBe(before + 1);
    expect(lastWish().routes.map((r) => r.name)).toEqual(["renamed"]);
    // The same name: nothing changes, nothing is sent.
    await routing.setServerRouting(routed.id, { mode: "routed", name: "Renamed" }, actor);
    expect(local.routing.applied.length).toBe(before + 1);
    expect((await ServerModel.findById(routed.id).lean())?.configRevision ?? 0).toBe(0);
  });

  it("refuses the 1001st routed server of a host and keeps applying the 1000 (Review Focus 1)", async () => {
    // One project may have them all here (the most the quota per project takes), and a rename keeps no hold.
    await SystemSettingsModel.updateOne({ key: "system" }, { $set: { routeQuota: 1000, routeHoldHours: 0 } });
    await ServerModel.insertMany(
      Array.from({ length: 1000 }, (_, i) => ({
        name: `s${i}`,
        projectKey: "big",
        identifier: `s${i}`,
        folderKey: `local:big-s${i}`,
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
    const create = await refusal(serverService.createServer("proj", input("extra", { route: { name: "extra" } }), actor));
    expect(create).toMatchObject({ statusCode: 409, code: "ROUTES_FULL" });
    expect(await ServerModel.countDocuments({ identifier: "extra" })).toBe(0);

    const plain = await seed("plain");
    const switched = await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "plain" }, actor));
    expect(switched).toMatchObject({ statusCode: 409, code: "ROUTES_FULL" });
    expect((await ServerModel.findById(plain.id).lean())?.route).toBeUndefined();

    // A rename of one of them still works, and every route is applied.
    const one = (await ServerModel.findOne({ identifier: "s7" }))!;
    await routing.setServerRouting(one.id, { mode: "routed", name: "seven" }, actor);
    expect(lastWish().routes).toHaveLength(1000);
  });

  it("refuses routing on a host without a domain (ROUTING_OFF)", async () => {
    await SystemSettingsModel.deleteMany({});
    expect(await refusal(serverService.createServer("proj", input("one", { route: { name: "one" } }), actor))).toMatchObject({
      statusCode: 409,
      code: "ROUTING_OFF",
    });
    const plain = await seed("plain");
    expect((await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "plain" }, actor))).code).toBe("ROUTING_OFF");
    expect(await ServerModel.countDocuments({ route: { $exists: true } })).toBe(0);
  });

  it("refuses a server whose container name the router cannot resolve (ROUTE_CONTAINER_NAME)", async () => {
    const long = "k".repeat(30);
    const tooLong = await refusal(
      serverService.createServer(long, input("i".repeat(30), { route: { name: "long" } }), actor),
    );
    expect(tooLong).toMatchObject({ statusCode: 409, code: "ROUTE_CONTAINER_NAME" });
    expect(await ServerModel.countDocuments({})).toBe(0);
    // aethera-mc-<key>-<identifier> is 63 characters here (11 + 25 + 1 + 26): still fine.
    const fits = await serverService.createServer("k".repeat(25), input("i".repeat(26), { route: { name: "fits" } }), actor);
    expect(fits.route?.name).toBe("fits");

    const dash = await seed("ends-", { projectKey: "proj" });
    expect((await refusal(routing.setServerRouting(dash.id, { mode: "routed", name: "dash" }, actor))).code).toBe(
      "ROUTE_CONTAINER_NAME",
    );
    const wide = await seed("w".repeat(60));
    expect((await refusal(routing.setServerRouting(wide.id, { mode: "routed", name: "wide" }, actor))).code).toBe(
      "ROUTE_CONTAINER_NAME",
    );
  });

  it("checks the RCON port of a routed server as before, but not its game port", async () => {
    await seed("holder", { port: 25570 });
    await serverService.createServer("proj", input("routed", { port: 25570, rconPort: 25575, route: { name: "routed" } }), actor);
    const taken = await refusal(
      serverService.createServer("proj", input("other", { port: 25599, rconPort: 25575, route: { name: "other" } }), actor),
    );
    expect(taken).toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
  });

  it("switches back to a port that is free only", async () => {
    const routed = await seed("back", { route: { name: "back" }, routeKey: "local:back", port: 25565 });
    await seed("holder", { port: 25600 });
    expect((await refusal(routing.setServerRouting(routed.id, { mode: "port", port: 25600 }, actor))).code).toBe("PORT_IN_USE");
    expect((await refusal(routing.setServerRouting(routed.id, { mode: "port", port: 0 }, actor))).statusCode).toBe(400);
    expect((await refusal(routing.setServerRouting(routed.id, { mode: "other" }, actor))).statusCode).toBe(400);
  });

  it("refuses a switch or a rename to a name another server of the host has, and lets a server take its old name back", async () => {
    await seed("holder", { route: { name: "lobby" }, routeKey: "local:lobby", port: 25565 });
    const plain = await seed("plain");
    expect(await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "lobby" }, actor))).toMatchObject({
      statusCode: 409,
      code: "ROUTE_NAME_TAKEN",
    });
    expect((await ServerModel.findById(plain.id).lean())?.route).toBeUndefined();

    const other = await seed("other", { route: { name: "hub" }, routeKey: "local:hub", port: 25565 });
    expect(await refusal(routing.setServerRouting(other.id, { mode: "routed", name: "Lobby" }, actor))).toMatchObject({
      statusCode: 409,
      code: "ROUTE_NAME_TAKEN",
    });
    expect((await ServerModel.findById(other.id).lean())?.routeKey).toBe("local:hub");

    await routing.setServerRouting(other.id, { mode: "routed", name: "arena" }, actor);
    await routing.setServerRouting(other.id, { mode: "routed", name: "hub" }, actor);
    expect((await ServerModel.findById(other.id).lean())).toMatchObject({ route: { name: "hub" }, routeKey: "local:hub" });
    expect(lastWish().routes.map((r) => r.name)).toEqual(["hub", "lobby"]);
  });

  it("gives a server on a node one address after each step: its name under the domain, or the node's address and its port", async () => {
    const node = await makeNode();
    const { playersDomain: domain, address: nodeAddress } = (await NodeModel.findById(node).lean())!;
    const created = await serverService.createServer("proj", input("alpha", { host: node, route: { name: "alpha" } }), actor);
    const id = String(created._id);
    const shown = async () =>
      address.serverAddress((await ServerModel.findById(id).lean())!, { address: nodeAddress ?? null, playersDomain: domain ?? null });

    expect(await shown()).toBe(`alpha.${domain}`);
    const toPort = await routing.setServerRouting(id, { mode: "port", port: 25580 }, actor);
    expect(toPort.address).toBe(`${nodeAddress}:25580`);
    expect(await shown()).toBe(`${nodeAddress}:25580`);
    const back = await routing.setServerRouting(id, { mode: "routed", name: "alpha" }, actor);
    expect(back.address).toBe(`alpha.${domain}`);
    const renamed = await routing.setServerRouting(id, { mode: "routed", name: "beta" }, actor);
    expect(renamed.address).toBe(`beta.${domain}`);
    expect(await shown()).toBe(`beta.${domain}`);
    expect(lastWish(remote.get(node)!).routes.map((r) => r.name)).toEqual(["beta"]);

    await serverService.deleteServer(id, actor);
    expect(lastWish(remote.get(node)!).routes).toEqual([]);
  });

  it("turns Paper's switch off with the first deploy after setServerRouting switched the server back to its port", async () => {
    const node = await makeNode();
    const created = await serverService.createServer(
      "proj",
      input("paperish", { host: node, route: { name: "paperish" }, serverType: "paper", version: "1.21.1" }),
      actor,
    );
    const id = String(created._id);
    await serverService.startServer(id, actor);
    expect((await ServerModel.findById(id).lean())?.proxySetUp).toBe("paper");
    await serverService.stopServer(id, actor);

    await routing.setServerRouting(id, { mode: "port", port: 25590 }, actor);
    await serverService.startServer(id, actor);

    const spec = [...remote.get(node)!.containers.values()].at(-1)!.spec;
    expect(spec.proxyOff).toBe("paper");
    expect(spec.routing).toBeUndefined();
    expect((await ServerModel.findById(id).lean())?.proxySetUp).toBeUndefined();
  });

  it("refuses a switch of a moving server", async () => {
    const mover = await seed("mover", { move: { id: new mongoose.Types.ObjectId(), to: "somewhere", since: new Date() } });
    expect((await refusal(routing.setServerRouting(mover.id, { mode: "routed", name: "mover" }, actor))).code).toBe("SERVER_MOVING");
  });
});

describe("the project's activity", () => {
  it("logs a switch to a name, a rename and a switch back, with who, from and to; a change to nothing is not logged", async () => {
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const plain = await seed("plain", { port: 25570 });

    await routing.setServerRouting(plain.id, { mode: "routed", name: "lobby" }, actor);
    await routing.setServerRouting(plain.id, { mode: "routed", name: "hub" }, actor);
    await routing.setServerRouting(plain.id, { mode: "routed", name: "Hub" }, actor);
    await routing.setServerRouting(plain.id, { mode: "port", port: 25580 }, actor);

    const entries = await ProjectLogModel.find({ action: "SERVER_ROUTING_CHANGED", "details.serverId": plain.id })
      .sort({ _id: 1 })
      .lean();
    const common = { serverId: plain.id, serverName: "plain" };
    expect(entries.map((e) => ({ projectKey: e.projectKey, actor: String(e.actor), details: e.details }))).toEqual([
      { projectKey: "proj", actor, details: { ...common, change: "routed", from: "25570", to: "lobby" } },
      { projectKey: "proj", actor, details: { ...common, change: "renamed", from: "lobby", to: "hub" } },
      { projectKey: "proj", actor, details: { ...common, change: "port", from: "hub", to: "25580" } },
    ]);
  });
});

describe("serverAddress", () => {
  it("is the name under the domain for a routed server, else the host's address and port", () => {
    expect(address.serverAddress({ port: 25565, route: { name: "a" } }, { address: "1.2.3.4", playersDomain: "mc.example.com" })).toBe(
      "a.mc.example.com",
    );
    expect(address.serverAddress({ port: 25570 }, { address: "1.2.3.4", playersDomain: "mc.example.com" })).toBe("1.2.3.4:25570");
    expect(address.serverAddress({ port: 25570 }, { address: null, playersDomain: null })).toBeNull();
  });
});

describe("a routed server and the move code", () => {
  it("refuses to go back on a move that kept no port once the server was switched to a name on the target", async () => {
    // Alpha's survival is routed on the panel's machine. Beta's server was moved
    // from there to a node by a panel that kept no port of it (the record has
    // neither port nor previousPort); the move waits for its confirmation, and
    // has given up its mark. Its port on the source is known nowhere any more.
    const node = await makeNode();
    const { ProjectModel } = await import("@/lib/db/models/project");
    const { ServerMoveModel } = await import("@/lib/db/models/server-move");
    const moves = await import("@/lib/services/server-move.service");
    await ProjectModel.deleteMany({ key: "beta" });
    await ProjectModel.create({ name: "Beta", key: "beta", owner: actor, members: [] });
    const alpha = await seed("alpha", { projectKey: "alpha", route: { name: "survival" }, routeKey: "local:survival", port: 25565 });
    const beta = await seed("beta", { projectKey: "beta", host: node, folderKey: `${node}:beta-beta`, port: 30050 });
    const move = await ServerMoveModel.create({
      serverId: beta._id,
      projectKey: "beta",
      identifier: "beta",
      serverName: "beta",
      from: "local",
      to: node,
      startedBy: actor,
      state: "moved",
      step: "done",
      sourceFolder: "proj-beta",
      asideOnSource: true,
      pending: [],
    });
    await routing.setServerRouting(beta.id, { mode: "routed", name: "survival" }, actor);
    const localWish = await sync.wishFor("local");

    const refused = await refusal(moves.revertMove(beta.id, actor, { understood: true }));

    expect(refused).toMatchObject({ statusCode: 409, code: "ROUTED_SERVER_MOVE" });
    expect(refused.message).toBe("Switch this server to its own port before you go back.");
    expect((await ServerMoveModel.findById(move._id).lean())?.state).toBe("moved");
    const stays = (await ServerModel.findById(beta.id).lean())!;
    expect(stays).toMatchObject({ host: node, route: { name: "survival" }, routeKey: `${node}:survival` });
    expect(stays.move ?? null).toBeNull();
    // Alpha keeps its hostname.
    expect(localWish.routes).toEqual([{ name: "survival", server: { id: alpha.id, projectKey: "alpha", identifier: "alpha" } }]);
    expect(await sync.wishFor("local")).toEqual(localWish);
    await ProjectModel.deleteMany({ key: "beta" });
  });

  it("keeps a server's name and its place on the host it moved from while the move may still bring it back", async () => {
    const node = await makeNode();
    const { ServerMoveModel } = await import("@/lib/db/models/server-move");
    const moveId = new mongoose.Types.ObjectId();
    // Switched onto the node, its start there not through yet.
    const mover = await seed("mover", {
      host: node,
      folderKey: `${node}:proj-mover`,
      route: { name: "lobby" },
      routeKey: `${node}:lobby`,
      port: 25565,
      move: { id: moveId, to: node, since: new Date(), routeName: "lobby" },
    });
    const move = await ServerMoveModel.create({
      _id: moveId,
      serverId: mover._id,
      projectKey: "proj",
      identifier: "mover",
      serverName: "mover",
      from: "local",
      to: node,
      startedBy: actor,
      state: "moving",
      step: "placed",
      route: { name: "lobby" },
      previousRoute: { name: "lobby" },
      previousPort: 25565,
    });
    await ServerModel.insertMany(
      Array.from({ length: 999 }, (_, i) => ({
        name: `s${i}`,
        projectKey: "big",
        identifier: `s${i}`,
        folderKey: `local:big-s${i}`,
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

    expect(await routing.isRouteNameFree("local", "lobby")).toBe(false);
    expect(await routing.isRouteNameFree("local", "lobby", mover.id)).toBe(true);
    expect((await refusal(routing.assertRouteRoom("local"))).code).toBe("ROUTES_FULL");

    // Moved: the source has given it up.
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { state: "moved", step: "done" } });
    await ServerModel.updateOne({ _id: mover._id }, { $unset: { move: 1 } });
    expect(await routing.isRouteNameFree("local", "lobby")).toBe(true);
    await routing.assertRouteRoom("local");
  });

  it("sees a server on the host by its name, whatever host its routeKey names (a record the move code switched)", async () => {
    // The review's probe: the move switched the record's host but kept its routeKey.
    const node = await makeNode();
    await seed("beta", { projectKey: "beta", route: { name: "survival" }, routeKey: `${node}:survival`, port: 25565 });

    expect(await routing.isRouteNameFree("local", "survival")).toBe(false);
    const clash = await refusal(serverService.createServer("alpha", input("alpha", { route: { name: "survival" } }), actor));
    expect(clash).toMatchObject({ statusCode: 409, code: "ROUTE_NAME_TAKEN" });
    const plain = await seed("plain");
    expect((await refusal(routing.setServerRouting(plain.id, { mode: "routed", name: "survival" }, actor))).code).toBe(
      "ROUTE_NAME_TAKEN",
    );
  });

  it("wishes neither of two servers that claim one name on a host, and logs it", async () => {
    // Record order must never decide who has a hostname: alpha's came first, beta's (moved) second.
    const node = await makeNode();
    await seed("alpha", { projectKey: "alpha", route: { name: "survival" }, routeKey: "local:survival", port: 25565 });
    await seed("beta", { projectKey: "beta", route: { name: "survival" }, routeKey: `${node}:survival`, port: 25565 });
    await seed("other", { route: { name: "lobby" }, routeKey: "local:lobby", port: 25565 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const wish = await sync.wishFor("local");

    expect(wish.routes.map((r) => r.name)).toEqual(["lobby"]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain("survival");
    error.mockRestore();
  });
});
