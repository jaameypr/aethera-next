import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { fakeHost } from "../nodes/harness/fake-host";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The hostname of the network whose node runs on the panel's own machine
// (#64): one of that machine's names, beside its servers', set by a member
// with network.settings who also holds nodes.manage, and sent to the panel's
// router alone. The port is the node's, never one a user says.

const walls = vi.hoisted(() => ({ asked: [] as string[], answer: async (): Promise<object> => ({}) }));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>()),
  cloudnetHostMetrics: (id: string) => {
    walls.asked.push(id);
    return walls.answer();
  },
}));
const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>(), engine: "engine-one" as string | null }));
vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    panelEngineId: async () => hosts.engine,
    getLocalHost: () => hosts.byId.get("local"),
    hostFor: (record: { host?: string | null } | null | undefined) =>
      hosts.byId.get(!record?.host ? "local" : record.host) ?? real.hostFor(record),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: () => true,
}));

setUpNetworkDb();

let route: typeof import("@/app/api/networks/[key]/local-route/route");
let service: typeof import("@/lib/networks/local-route.service");
let sync: typeof import("@/lib/routing/routes-sync");
let names: typeof import("@/lib/routing/server-routing.service");
let holds: typeof import("@/lib/routing/route-holds");
let nodes: typeof import("@/lib/nodes/node.service");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let RouteHoldModel: typeof import("@/lib/db/models/route-hold").RouteHoldModel;

let local: ReturnType<typeof fakeHost>;
let f: NetworkFixture;
let nodeId: string;

beforeAll(async () => {
  route = await import("@/app/api/networks/[key]/local-route/route");
  service = await import("@/lib/networks/local-route.service");
  sync = await import("@/lib/routing/routes-sync");
  names = await import("@/lib/routing/server-routing.service");
  holds = await import("@/lib/routing/route-holds");
  nodes = await import("@/lib/nodes/node.service");
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ ServerModel } = await import("@/lib/db/models/server"));
  ({ UserModel } = await import("@/lib/db/models/user"));
  ({ SystemSettingsModel } = await import("@/lib/db/models/system-settings"));
  ({ ProjectLogModel } = await import("@/lib/db/models/project-log"));
  ({ RouteHoldModel } = await import("@/lib/db/models/route-hold"));
  await ServerModel.syncIndexes();
  await RouteHoldModel.syncIndexes();
});

beforeEach(async () => {
  for (const model of [ServerModel, SystemSettingsModel, RouteHoldModel]) await (model as unknown as mongoose.Model<never>).deleteMany({});
  delete process.env.AETHERA_LOCAL_HOST;
  hosts.engine = "engine-one";
  hosts.byId.clear();
  local = fakeHost("local");
  hosts.byId.set("local", local.host);
  sync.forgetRoutes();
  await SystemSettingsModel.create({ key: "system", playersDomain: "mc.example.com" });
  f = await networkFixture();
  nodeId = await hereIn(f.id);
  await UserModel.updateOne({ _id: f.users.admin }, { $push: { permissions: { name: "nodes.manage", allow: true } } });
});

/** An active CloudNet node of that network on the panel's machine. */
async function hereIn(networkId: string, name = "here"): Promise<string> {
  const id = await activeCloudnetNode(networkId, name);
  await NodeModel.updateOne(
    { _id: id },
    { $set: { local: { engine: "engine-one", hosts: ["local"], proxyPort: 44950, servicePorts: [44955, 45954], memoryMaxMb: 4096, since: new Date() } } },
  );
  return id;
}

let count = 0;
const server = (routeName: string, extra: Record<string, unknown> = {}) => {
  count += 1;
  return ServerModel.create({
    name: `s${count}`,
    projectKey: "demo",
    identifier: `s${count}`,
    folderKey: `local:demo-s${count}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 25565,
    memory: 1024,
    status: "stopped",
    route: { name: routeName },
    routeKey: `local:${routeName}`,
    ...extra,
  });
};

const call = (method: "GET" | "PUT" | "DELETE", user: string, body?: unknown, key = f.key) =>
  callRoute(route[method], { method, user, params: { key }, body });
const put = (name: unknown, more: object = {}, user = f.users.admin) => call("PUT", user, { name, ...more });
const stored = async () => (await NetworkModel.findById(f.id).lean())?.localRoute;
const lastWish = () => local.routing.applied.at(-1);
const entries = async () =>
  (await ProjectLogModel.find({ action: "NETWORK_ROUTE_CHANGED" }).sort({ _id: 1 }).lean()).map((e) => ({ key: e.projectKey, ...(e.details as object) }));

describe("setting the hostname", () => {
  it("stores the name, sends the panel's router the node's own port, and logs it in the network", async () => {
    const res = await put("Lobby", { proxyProtocol: true, port: 22, backend: "10.0.0.5:22" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.route).toMatchObject({ reason: null, domain: "mc.example.com", name: "lobby", hostname: "lobby.mc.example.com", proxyProtocol: true });
    expect(body.setup).toEqual({
      proxyPort: 44950,
      servicePorts: [44955, 45954],
      memoryMaxMb: 4096,
      commands: ["tasks task Proxy set startPort 44950", "tasks task Proxy set hostAddress public"],
      walls: null,
    });
    expect(await stored()).toEqual({ name: "lobby", proxyProtocol: true });
    expect(lastWish()).toEqual({ domain: "mc.example.com", routes: [], cloudnet: { name: "lobby", port: 44950, proxyProtocol: true } });
    expect(await entries()).toMatchObject([
      { key: `_network:${f.id}`, networkId: f.id, networkKey: f.key, from: null, to: "lobby", proxyProtocol: true },
    ]);
  });

  it("changes nothing and logs nothing when it is the same already", async () => {
    await put("lobby");
    const sent = local.routing.applied.length;
    expect((await put("lobby", { proxyProtocol: false })).status).toBe(200);
    expect(await entries()).toHaveLength(1);
    expect(local.routing.applied).toHaveLength(sent);
  });

  it("is for a member with network.settings who also holds nodes.manage; everyone else of the network only looks", async () => {
    // network.settings alone (the owner here), nodes.manage alone, neither.
    await UserModel.updateOne({ _id: f.users.viewer }, { $push: { permissions: { name: "nodes.manage", allow: true } } });
    for (const user of [f.users.owner, f.users.viewer, f.users.manager]) {
      expect((await put("lobby", {}, user)).status).toBe(403);
      expect((await call("DELETE", user)).status).toBe(403);
    }
    expect((await put("lobby", {}, f.users.superadmin)).status).toBe(404);
    expect((await put("lobby", {}, f.users.outsider)).status).toBe(404);
    expect(await stored()).toBeUndefined();

    await put("lobby");
    const seen = async (user: string) => (await call("GET", user)).json();
    expect(await seen(f.users.owner)).toMatchObject({ route: { hostname: "lobby.mc.example.com" }, setup: null, canChange: false });
    expect(await seen(f.users.viewer)).toMatchObject({ setup: { proxyPort: 44950 }, canChange: false });
    expect(await seen(f.users.admin)).toMatchObject({ setup: { proxyPort: 44950 }, canChange: true });
    expect((await call("GET", f.users.outsider)).status).toBe(404);
  });

  it("is 404 for a network whose node is elsewhere, and its page has none to show", async () => {
    const { createNetwork } = await import("@/lib/networks/network.service");
    const other = await createNetwork("Other", "other-net", f.users.admin);
    await activeCloudnetNode(other.id, "far");
    const res = await call("PUT", f.users.admin, { name: "lobby" }, "other-net");
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("NO_LOCAL_NODE");
    expect(await (await call("GET", f.users.admin, undefined, "other-net")).json()).toMatchObject({ route: null, setup: null });
    expect((await NetworkModel.findById(other.id).lean())?.localRoute).toBeUndefined();
  });

  it("refuses a name that is none, and a PROXY switch that is no boolean", async () => {
    for (const bad of ["", "a.b", "-a", "a".repeat(64), "xn--lobby", 5, null, undefined, { $ne: 1 }]) {
      const res = await put(bad);
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    expect((await put("lobby", { proxyProtocol: "yes" })).status).toBe(400);
    expect((await call("PUT", f.users.admin, "[]")).status).toBe(400);
    expect(await stored()).toBeUndefined();
    expect(await entries()).toEqual([]);
  });

  it("is refused without a players' domain, and where the panel's machine runs no servers", async () => {
    await SystemSettingsModel.deleteMany({});
    let res = await put("lobby");
    expect([res.status, (await res.json()).code]).toEqual([409, "ROUTING_OFF"]);
    expect((await (await call("GET", f.users.admin)).json()).route).toMatchObject({ reason: "no-domain", hostname: null });

    process.env.AETHERA_LOCAL_HOST = "off";
    res = await put("lobby");
    expect([res.status, (await res.json()).code]).toEqual([409, "LOCAL_HOST_OFF"]);
    expect((await (await call("GET", f.users.admin)).json()).route).toMatchObject({ reason: "host-off", hostname: null });
  });

  it("takes the hostname away again, and holds the name for the network", async () => {
    await put("lobby");
    expect((await call("DELETE", f.users.admin)).status).toBe(200);
    expect(await stored()).toBeUndefined();
    expect(lastWish()).toEqual({ domain: "mc.example.com", routes: [] });
    expect((await entries())[1]).toMatchObject({ from: "lobby", to: null });
    // A project cannot take it meanwhile, the network can; the admins' list says whose it is.
    expect(await names.isRouteNameFree("local", "lobby", undefined, "demo")).toBe(false);
    expect(await holds.listRouteHolds()).toMatchObject([{ name: "lobby", projectKey: null, network: "Lobby net" }]);
    expect((await put("lobby")).status).toBe(200);
    // Taking away what is not there is no change.
    await call("DELETE", f.users.admin);
    const logged = (await entries()).length;
    expect((await call("DELETE", f.users.admin)).status).toBe(200);
    expect(await entries()).toHaveLength(logged);
  });
});

describe("one set of names on the machine", () => {
  it("a server's name is refused for the network, one held for a project too, and the network's for a server", async () => {
    await server("taken");
    let res = await put("taken");
    expect([res.status, (await res.json()).code]).toEqual([409, "ROUTE_NAME_TAKEN"]);
    await names.holdRouteName("local", "given-up", "demo");
    res = await put("given-up");
    expect([res.status, (await res.json()).code]).toEqual([409, "ROUTE_NAME_HELD"]);

    await put("lobby");
    await expect(names.assertRouteNameFree("local", "lobby", undefined, "demo")).rejects.toMatchObject({ code: "ROUTE_NAME_TAKEN" });
    expect(await names.isRouteNameFree(null, "lobby", undefined, "demo")).toBe(false);
    // On another host it is another hostname.
    const far = await NodeModel.create({ name: "far", state: "active", createdBy: new mongoose.Types.ObjectId() });
    expect(await names.isRouteNameFree(far._id.toString(), "lobby", undefined, "demo")).toBe(true);
  });

  it("at once, the network or the server gets the name, never both", async () => {
    for (let round = 0; round < 10; round++) {
      await ServerModel.deleteMany({});
      await RouteHoldModel.deleteMany({});
      await NetworkModel.updateOne({ _id: f.id }, { $unset: { localRoute: 1 } });
      const one = await server("before");
      const [network, switched] = await Promise.all([
        put("wanted").then((res) => res.status === 200),
        names.setServerRouting(String(one._id), { mode: "routed", name: "wanted" }, f.users.admin).then(() => true, () => false),
      ]);
      expect([network, switched].filter(Boolean)).toHaveLength(1);
      const wish = await sync.wishFor("local");
      expect([...wish.routes.map((r) => r.name), wish.cloudnet?.name].filter((n) => n === "wanted")).toHaveLength(1);
    }
  });

  it("a server that has the name all the same keeps it, and the route to CloudNet is left out", async () => {
    await put("lobby");
    await server("lobby");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const wish = await sync.wishFor("local");
    expect(wish.routes.map((r) => r.name)).toEqual(["lobby"]);
    expect(wish).not.toHaveProperty("cloudnet");
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("the rules around CloudNet there", () => {
  const read = async (user: string) => (await (await call("GET", user)).json()) as { setup: { walls: unknown } | null };
  beforeEach(() => {
    walls.asked = [];
  });

  it("are told to who manages nodes, as the node says them", async () => {
    walls.answer = async () => ({ walls: { state: "kept", lostAt: 1_790_000_000 } });
    expect((await read(f.users.admin)).setup?.walls).toEqual({ state: "kept", lostAt: 1_790_000_000 });
    expect(walls.asked).toEqual([nodeId]);
    walls.asked = [];
    expect((await read(f.users.owner)).setup).toBeNull();
    expect(walls.asked).toEqual([]);
  });

  it("are not known while the node does not say, and the page does not wait for it", async () => {
    walls.answer = async () => {
      throw new Error("HOST_UNREACHABLE");
    };
    expect((await read(f.users.admin)).setup?.walls).toBeNull();
    // A runner that says nothing of them.
    walls.answer = async () => ({ cores: 1 });
    expect((await read(f.users.admin)).setup?.walls).toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      walls.answer = () => new Promise(() => {});
      const answer = service.localRouteOf({ id: f.id }, true);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await answer)?.setup?.walls).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("where the route goes", () => {
  it("only into the wish of the panel's machine, never a node's", async () => {
    await put("lobby");
    const far = await NodeModel.create({ name: "far", state: "active", createdBy: new mongoose.Types.ObjectId(), playersDomain: "far.example.com" });
    expect(await sync.wishFor(far._id.toString())).toEqual({ domain: "far.example.com", routes: [] });
    expect(await sync.wishFor(nodeId)).not.toHaveProperty("cloudnet");
    expect(await sync.wishFor("local")).toHaveProperty("cloudnet");
  });

  it("nowhere once the panel runs on another machine", async () => {
    await put("lobby");
    hosts.engine = "engine-two";
    expect(await sync.wishFor("local")).toEqual({ domain: "mc.example.com", routes: [] });
    expect(await service.localRouteOf({ id: f.id }, true)).toBeNull();
  });

  it("nowhere once the node is revoked: the name goes, the router is told, and the next node starts without one", async () => {
    await put("lobby");
    await nodes.revokeNode(nodeId, f.users.admin);
    expect(await stored()).toBeUndefined();
    expect(lastWish()).toEqual({ domain: "mc.example.com", routes: [] });
    expect(await names.isRouteNameFree("local", "lobby", undefined, "demo")).toBe(false);
    await hereIn(f.id, "again");
    expect(await sync.wishFor("local")).not.toHaveProperty("cloudnet");
  });

  it("to the network's node that is here now, also once one from before a move of the panel is revoked", async () => {
    await put("lobby");
    const before = await activeCloudnetNode(f.id, "before");
    await NodeModel.updateOne(
      { _id: before },
      { $set: { local: { engine: "engine-zero", hosts: ["local"], proxyPort: 44950, servicePorts: [44955, 45954], memoryMaxMb: 4096, at: new Date() } } },
    );
    await nodes.revokeNode(before, f.users.admin);
    expect(await stored()).toEqual({ name: "lobby", proxyProtocol: false });
  });

  it("a router that cannot be told keeps the change, which is sent again later", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const apply = vi.spyOn(local.host.routing, "apply").mockRejectedValueOnce(new Error("Docker is away"));
    expect((await put("lobby")).status).toBe(200);
    expect(await stored()).toEqual({ name: "lobby", proxyProtocol: false });
    apply.mockRestore();
    warn.mockRestore();
    await sync.syncRoutes("local");
    expect(lastWish()?.cloudnet?.name).toBe("lobby");
  });
});
