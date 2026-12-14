import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { fakeHost } from "./harness/fake-host";
import { guardHost } from "@/host/guard";

// The routes of each host (hostname routing): the wish per host, what is sent
// and when, and the rebuild when a node connects. Each host is a fake host.

const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const online = vi.hoisted(() => ({ ids: new Set<string>() }));

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => hosts.byId.get("local"),
    hostFor: (record: { host?: string | null } | null | undefined) =>
      hosts.byId.get(!record?.host ? "local" : record.host) ?? real.hostFor(record),
    // The fake host's router needs no start.
    startLocalRouting: vi.fn(async () => {}),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => online.ids.has(id),
}));

// The node's autonomy list (sent by compareNode) goes nowhere: no runner here.
vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async () => ({})),
}));

let mongo: MongoMemoryServer;
let sync: typeof import("@/lib/routing/routes-sync");
let listener: typeof import("@/lib/docker/event-listener");
let runnerSupport: typeof import("@/lib/nodes/runner-support");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;

const someone = new mongoose.Types.ObjectId();
let counter = 0;
let local: ReturnType<typeof fakeHost>;
const remote = new Map<string, ReturnType<typeof fakeHost>>();

async function makeNode(extra: Record<string, unknown> = {}) {
  counter += 1;
  const node = await NodeModel.create({
    name: `node-${counter}`,
    state: "active",
    createdBy: someone,
    runnerProtocol: 3,
    ...extra,
  });
  const id = node._id.toString();
  const host = fakeHost(`node-${counter}`);
  remote.set(id, host);
  hosts.byId.set(id, host.host);
  online.ids.add(id);
  return id;
}

async function makeServer(host: string | undefined, identifier: string, route?: string) {
  counter += 1;
  return ServerModel.create({
    name: identifier,
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 20000 + counter,
    memory: 1024,
    ...(host ? { host } : {}),
    ...(route ? { route: { name: route }, routeKey: `${host ?? "local"}:${route}` } : {}),
  });
}

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  runnerSupport = await import("@/lib/nodes/runner-support");
  sync = await import("@/lib/routing/routes-sync");
  listener = await import("@/lib/docker/event-listener");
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
  hosts.byId.clear();
  remote.clear();
  online.ids.clear();
  runnerSupport.forgetRunners();
  sync.forgetRoutes();
  delete process.env.AETHERA_LOCAL_HOST;
  local = fakeHost("local");
  hosts.byId.set("local", local.host);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the wish of a host", () => {
  it("wishes the routed servers of the host, sorted, and none of another host or with their own port", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    const b = await makeNode({ playersDomain: "node2.mc.test" });
    await makeServer(a, "bravo", "bravo");
    await makeServer(a, "alpha", "alpha");
    await makeServer(a, "gamma");
    await makeServer(b, "delta", "delta");
    await makeServer(undefined, "epsilon", "epsilon");

    const wish = await sync.wishFor(a);
    expect(wish.domain).toBe("node1.mc.test");
    expect(wish.routes.map((r) => r.name)).toEqual(["alpha", "bravo"]);
    expect(wish.routes[0].server).toMatchObject({ projectKey: "proj", identifier: "alpha" });
    expect((await sync.wishFor(b)).routes.map((r) => r.name)).toEqual(["delta"]);
  });

  it("leaves out a server the router cannot reach by its container's name, says so, and the rest passes the runner's guard (#92)", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    await makeServer(a, "alpha", "alpha");
    // Made through the API before the check, or by hand: a project key of 70 characters, a capital, a container name over 63.
    const long = await makeServer(a, "bravo", "bravo");
    await ServerModel.updateOne({ _id: long._id }, { $set: { projectKey: "k".repeat(70) } });
    const capital = await makeServer(a, "charlie", "charlie");
    await ServerModel.collection.updateOne({ _id: capital._id }, { $set: { projectKey: "Proj" } });
    const tooLong = await makeServer(a, "delta", "delta");
    await ServerModel.updateOne({ _id: tooLong._id }, { $set: { projectKey: "k".repeat(40), identifier: "i".repeat(20) } });
    await makeServer(a, "echo", "echo");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const wish = await sync.wishFor(a);
    expect(wish.routes.map((r) => r.name)).toEqual(["alpha", "echo"]);
    for (const left of [long, capital, tooLong]) {
      expect(errors.mock.calls.some((call) => String(call[0]).includes(left._id.toString()))).toBe(true);
    }

    // The whole wish goes through the guard of a node's runner: no route of the host is held back.
    const inner = fakeHost("guarded");
    await guardHost(inner.host).routing.apply(wish);
    expect(inner.routing.applied).toEqual([wish]);
  });

  it("is the off-wish for a host without a domain, and takes the panel's domain for the local host", async () => {
    await makeServer(undefined, "epsilon", "epsilon");
    expect(await sync.wishFor("local")).toEqual({ domain: null, routes: [] });
    await SystemSettingsModel.create({ key: "system", playersDomain: "panel.mc.test" });
    const wish = await sync.wishFor("local");
    expect(wish.domain).toBe("panel.mc.test");
    expect(wish.routes.map((r) => r.name)).toEqual(["epsilon"]);
    process.env.AETHERA_LOCAL_HOST = "off";
    expect(await sync.playersDomainOf("local")).toBeNull();
  });
});

describe("sending the wish", () => {
  it("sends a wish once, again when forced or changed, and two at once in order", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    await makeServer(a, "alpha", "alpha");
    const applied = remote.get(a)!.routing.applied;

    const first = await sync.syncRoutes(a);
    expect(first?.router).toBe("running");
    expect(applied).toHaveLength(1);
    await sync.syncRoutes(a);
    expect(applied).toHaveLength(1);
    await sync.syncRoutes(a, { force: true });
    expect(applied).toHaveLength(2);

    await makeServer(a, "bravo", "bravo");
    await Promise.all([sync.syncRoutes(a), sync.syncRoutes(a)]);
    // The second of two at once finds the first one's wish already sent.
    expect(applied).toHaveLength(3);
    expect(applied[2].routes.map((r) => r.name)).toEqual(["alpha", "bravo"]);
    expect(sync.lastRoutingState(a)?.state.router).toBe("running");
  });

  it("sends a failed wish again next time", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    const host = remote.get(a)!;
    const apply = vi.spyOn(host.routing, "apply").mockRejectedValueOnce(new Error("away"));
    await expect(sync.syncRoutes(a)).rejects.toThrow("away");
    await sync.syncRoutes(a);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("sends no routing order to a host without a domain (#78 Done when 3)", async () => {
    const a = await makeNode();
    await makeServer(a, "alpha", "alpha");
    await makeServer(undefined, "epsilon", "epsilon");
    expect(await sync.syncRoutes(a)).toBeNull();
    expect(await sync.syncRoutes("local")).toBeNull();
    expect(remote.get(a)!.routing.applied).toEqual([]);
    expect(local.routing.applied).toEqual([]);
  });

  it("sends nothing to the panel's machine when it takes no servers", async () => {
    await SystemSettingsModel.create({ key: "system", playersDomain: "panel.mc.test" });
    process.env.AETHERA_LOCAL_HOST = "off";
    expect(await sync.syncRoutes("local")).toBeNull();
    expect(local.routing.applied).toEqual([]);
  });
});

describe("a node the panel cannot give routing orders", () => {
  it("sends nothing and says needs-update when the runner drops to protocol 2 (Review Focus 5)", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    const server = await makeServer(a, "alpha", "alpha");
    expect(await sync.hostRouting(a)).toBe("on");
    await sync.syncRoutes(a);
    const applied = remote.get(a)!.routing.applied;
    expect(applied).toHaveLength(1);

    await NodeModel.updateOne({ _id: a }, { runnerProtocol: 2 });
    runnerSupport.noteRunner(a, { version: "1.0.0", protocol: 2 });
    expect(await sync.hostRouting(a)).toBe("needs-update");
    expect(await sync.syncRoutes(a, { force: true })).toBeNull();
    expect(applied).toHaveLength(1);

    // Its servers keep their records.
    const kept = await ServerModel.findById(server._id).lean();
    expect(kept?.route).toEqual({ name: "alpha" });
    expect(kept?.routeKey).toBe(`${a}:alpha`);
  });

  it("sends nothing to a node that is offline, and its servers keep their records", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    const server = await makeServer(a, "alpha", "alpha");
    online.ids.delete(a);
    expect(await sync.syncRoutes(a, { force: true })).toBeNull();
    expect(remote.get(a)!.routing.applied).toEqual([]);
    expect((await ServerModel.findById(server._id).lean())?.route).toEqual({ name: "alpha" });
    expect(await sync.hostRouting(a)).toBe("on");
  });

  it("is off for a host without a domain, and for an old runner without one", async () => {
    const a = await makeNode({ runnerProtocol: 2 });
    expect(await sync.hostRouting(a)).toBe("off");
    expect(await sync.hostRouting("local")).toBe("off");
  });
});

describe("a node that connects", () => {
  it("sends the wish again when a node connects (compareNode)", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    await makeServer(a, "alpha", "alpha");
    await sync.syncRoutes(a);
    const applied = remote.get(a)!.routing.applied;
    expect(applied).toHaveLength(1);

    await listener.compareNode(a);
    expect(applied).toHaveLength(2);
    expect(applied[1].routes.map((r) => r.name)).toEqual(["alpha"]);
  });

  it("asks whether it hardens before it checks the kept containers: one made without hardening goes", async () => {
    const outbox = await import("@/lib/nodes/outbox");
    const { deployConfigFromDoc } = await import("@/lib/docker/helpers");
    const { fingerprintDataDir, serverRef } = await import("@/lib/hosts");
    const { toContainerSpec } = await import("@/host/container-spec");
    const a = await makeNode();
    const made = await makeServer(a, "kept");
    const server = made.toObject();
    // Kept by a soft stop while the node did not harden: made from these settings, without the label.
    const host = remote.get(a)!.host;
    const { containerId } = await host.containers.deploy(
      serverRef(server),
      toContainerSpec(deployConfigFromDoc(server, fingerprintDataDir(server))),
    );
    await host.containers.stop(containerId, 10);
    await ServerModel.updateOne({ _id: made._id }, { $set: { status: "stopped", containerId, containerStatus: "exited" } });

    // Its runner now hardens (the install command's --update --server-hardening).
    vi.mocked(outbox.sendOrder).mockImplementation((async (_node: string, type: string) =>
      type === "node.hardening" ? { on: true } : {}) as never);
    try {
      await listener.compareNode(a);
    } finally {
      vi.mocked(outbox.sendOrder).mockImplementation((async () => ({})) as never);
    }

    expect((await NodeModel.findById(a).lean())?.serverHardening).toBe(true);
    expect(await host.containers.inspect(containerId)).toBeNull();
    expect((await ServerModel.findById(made._id).lean())?.containerId).toBeUndefined();
  });

  it("turns the router off once a node whose domain was cleared while away connects", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    await sync.syncRoutes(a);
    const applied = remote.get(a)!.routing.applied;
    // The domain was cleared while the node was away.
    await NodeModel.updateOne({ _id: a }, { $unset: { playersDomain: 1 }, routingOffPending: true });

    await listener.compareNode(a);
    expect(applied).toHaveLength(2);
    expect(applied[1]).toEqual({ domain: null, routes: [] });
    expect((await NodeModel.findById(a).lean())?.routingOffPending).toBeUndefined();

    // Sent once: nothing more is sent to a host without a domain.
    await listener.compareNode(a);
    expect(applied).toHaveLength(2);
  });

  it("keeps the off-wish pending when the node cannot be told, for the panel's machine too", async () => {
    await SystemSettingsModel.create({ key: "system", routingOffPending: true });
    vi.spyOn(local.routing, "apply").mockRejectedValueOnce(new Error("docker down"));
    await expect(sync.syncRoutes("local")).rejects.toThrow("docker down");
    expect((await sync.syncRoutes("local"))?.router).toBe("off");
    expect(local.routing.applied).toEqual([{ domain: null, routes: [] }]);
    expect((await SystemSettingsModel.findOne({ key: "system" }).lean())?.routingOffPending).toBeUndefined();
    expect(await sync.syncRoutes("local")).toBeNull();
  });
});

describe("the rebuild every minute and at the panel's start (syncAllRoutes, startEventListener)", () => {
  const down = (router: "restarting" | "stopped" | "off") => ({
    router,
    current: true,
    startedAt: null,
    detail: router === "restarting" ? "exit code 1" : null,
    routes: [],
    networks: 1,
  });
  const up = { router: "running" as const, current: true, startedAt: 1, detail: null, routes: [], networks: 1 };

  it("asks a router whose wish did not change for its state, and sends the whole wish again when it does not run", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    await makeServer(a, "alpha", "alpha");
    await sync.syncRoutes(a);
    const host = remote.get(a)!;
    // The router crashed after it took the wish: the last answer still says running.
    expect(sync.lastRoutingState(a)?.state.router).toBe("running");
    const status = vi.spyOn(host.routing, "status").mockResolvedValue(down("restarting"));
    const apply = vi.spyOn(host.routing, "apply").mockResolvedValueOnce(down("restarting"));

    await listener.syncAllRoutes();

    expect(status).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0].routes.map((r) => r.name)).toEqual(["alpha"]);
    // What the pages and the server's "reachable" read is the state now.
    expect(sync.lastRoutingState(a)?.state.router).toBe("restarting");

    // A router that runs again is only asked.
    status.mockResolvedValue(up);
    await listener.syncAllRoutes();
    expect(status).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(sync.lastRoutingState(a)?.state.router).toBe("running");
  });

  it("sends a changed wish without asking first", async () => {
    const a = await makeNode({ playersDomain: "node1.mc.test" });
    await makeServer(a, "alpha", "alpha");
    await sync.syncRoutes(a);
    const host = remote.get(a)!;
    const status = vi.spyOn(host.routing, "status");
    await makeServer(a, "bravo", "bravo");

    await listener.syncAllRoutes();

    expect(status).not.toHaveBeenCalled();
    expect(host.routing.applied).toHaveLength(2);
    expect(host.routing.applied[1].routes.map((r) => r.name)).toEqual(["alpha", "bravo"]);
  });

  it("sends nothing to and asks nothing of a host without a domain", async () => {
    const a = await makeNode();
    await makeServer(a, "alpha");
    const status = vi.spyOn(remote.get(a)!.routing, "status");
    const localStatus = vi.spyOn(local.routing, "status");

    await listener.syncAllRoutes();

    expect(remote.get(a)!.routing.applied).toEqual([]);
    expect(local.routing.applied).toEqual([]);
    expect(status).not.toHaveBeenCalled();
    expect(localStatus).not.toHaveBeenCalled();
  });

  it("rebuilds the panel's machine too, but not when a runner on it is its host (AETHERA_LOCAL_HOST=off)", async () => {
    await SystemSettingsModel.create({ key: "system", playersDomain: "panel.mc.test" });
    await makeServer(undefined, "epsilon", "epsilon");
    await sync.syncRoutes("local");
    const status = vi.spyOn(local.routing, "status").mockResolvedValue(down("off"));

    await listener.syncAllRoutes();
    expect(status).toHaveBeenCalledTimes(1);
    expect(local.routing.applied).toHaveLength(2);

    process.env.AETHERA_LOCAL_HOST = "off";
    await listener.syncAllRoutes();
    expect(status).toHaveBeenCalledTimes(1);
    expect(local.routing.applied).toHaveLength(2);
  });

  it("sends the panel's machine its whole wish at the panel's start, even one it took before", async () => {
    await SystemSettingsModel.create({ key: "system", playersDomain: "panel.mc.test" });
    await makeServer(undefined, "epsilon", "epsilon");
    await sync.syncRoutes("local");
    expect(local.routing.applied).toHaveLength(1);
    vi.spyOn(local.routing, "status").mockResolvedValue(up);

    await listener.startEventListener();

    await vi.waitFor(() => expect(local.routing.applied).toHaveLength(2));
    expect(local.routing.applied[1]).toEqual(local.routing.applied[0]);
  });
});
