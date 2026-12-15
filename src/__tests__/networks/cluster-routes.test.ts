import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The routes of a network's cluster (#63): everyone in the network sees it,
// only who also holds the global nodes.manage changes it, a node of another
// network is none, and nothing that restarts CloudNet goes unconfirmed.

const calls = vi.hoisted(() => ({
  connectNode: vi.fn(async () => {}),
  applyCluster: vi.fn(async () => {}),
  removeFromNetwork: vi.fn(async () => {}),
  backToStandalone: vi.fn(async () => {}),
  sayToJob: vi.fn(async () => true),
  dismissJob: vi.fn(async () => {}),
  setNodeEndpoint: vi.fn(async () => ({ told: true })),
}));
vi.mock("@/lib/networks/cluster-connect", () => ({ connectNode: calls.connectNode, applyCluster: calls.applyCluster }));
vi.mock("@/lib/networks/cluster-remove", () => ({
  removalOf: async () => ({ services: [], known: true, drains: false, online: true, backups: 0 }),
  removeFromNetwork: calls.removeFromNetwork,
  backToStandalone: calls.backToStandalone,
}));
vi.mock("@/lib/networks/cluster-job", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/networks/cluster-job")>()),
  sayToJob: calls.sayToJob,
  dismissJob: calls.dismissJob,
}));
vi.mock("@/lib/networks/cluster-view", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/networks/cluster-view")>()),
  setNodeEndpoint: calls.setNodeEndpoint,
}));

setUpNetworkDb();

let f: NetworkFixture;
let node: string;
let alien: string;
type Route = { handler: unknown; method: string; body?: unknown; node?: true };
let CHANGES: Record<string, Route>;

beforeAll(async () => {
  const cluster = await import("@/app/api/networks/[key]/cluster/route");
  const connect = await import("@/app/api/networks/[key]/nodes/[nodeId]/connect/route");
  const endpoint = await import("@/app/api/networks/[key]/nodes/[nodeId]/endpoint/route");
  const removal = await import("@/app/api/networks/[key]/nodes/[nodeId]/removal/route");
  CHANGES = {
    apply: { handler: cluster.POST, method: "POST", body: { action: "apply" } },
    dismiss: { handler: cluster.POST, method: "POST", body: { action: "dismiss", job: "j1" } },
    standalone: { handler: cluster.POST, method: "POST", body: { action: "standalone", restart: true } },
    connect: { handler: connect.POST, method: "POST", body: { restart: true }, node: true },
    endpoint: { handler: endpoint.PUT, method: "PUT", body: { host: "198.51.100.1", port: 51821 }, node: true },
    remove: { handler: removal.POST, method: "POST", body: { action: "start", wait: true }, node: true },
    now: { handler: removal.POST, method: "POST", body: { action: "now" }, node: true },
    cancel: { handler: removal.POST, method: "POST", body: { action: "cancel" }, node: true },
  };
});

beforeEach(async () => {
  for (const call of Object.values(calls)) call.mockClear();
  calls.sayToJob.mockResolvedValue(true);
  f = await networkFixture();
  const other = await networkFixture();
  node = await activeCloudnetNode(f.id, "vm-a");
  alien = await activeCloudnetNode(other.id, "vm-x");
  const { UserModel } = await import("@/lib/db/models/user");
  await UserModel.updateOne({ _id: f.users.manager }, { $set: { permissions: [{ name: "nodes.manage", allow: true }] } });
});

const call = (route: Route, user: string | null, nodeId = node, body = route.body) =>
  callRoute(route.handler, { method: route.method, user, params: { key: f.key, ...(route.node ? { nodeId } : {}) }, body });
const called = () => Object.values(calls).reduce((sum, one) => sum + one.mock.calls.length, 0);

describe("changing a network's cluster", () => {
  it("is for a member who manages nodes, and for nobody else", async () => {
    for (const [name, route] of Object.entries(CHANGES)) {
      expect((await call(route, null)).status, name).toBe(401);
      expect((await call(route, f.users.outsider)).status, name).toBe(404);
      expect((await call(route, f.users.superadmin)).status, name).toBe(404);
      for (const user of [f.users.viewer, f.users.admin, f.users.owner]) expect((await call(route, user)).status, name).toBe(403);
    }
    expect(called()).toBe(0);
    for (const [name, route] of Object.entries(CHANGES)) expect((await call(route, f.users.manager)).ok, name).toBe(true);
    expect(calls.applyCluster).toHaveBeenCalledWith(f.id, f.users.manager);
    expect(calls.backToStandalone).toHaveBeenCalledWith(f.id, f.users.manager);
    expect(calls.dismissJob).toHaveBeenCalledWith(f.id, "j1");
    expect(calls.connectNode).toHaveBeenCalledWith(f.id, node, f.users.manager);
    expect(calls.setNodeEndpoint).toHaveBeenCalledWith(f.id, node, f.users.manager, { host: "198.51.100.1", port: 51821 });
    expect(calls.removeFromNetwork).toHaveBeenCalledWith(f.id, node, f.users.manager, { wait: true });
    expect(calls.sayToJob.mock.calls).toEqual([[f.id, node, "now", f.users.manager], [f.id, node, "cancel", f.users.manager]]);
  });

  it("takes no node of another network, and no id that is none", async () => {
    for (const [name, route] of Object.entries(CHANGES)) {
      if (!route.node) continue;
      for (const id of [alien, "x", "[object Object]"]) {
        const res = await call(route, f.users.manager, id);
        expect(res.status, name).toBe(404);
        expect(await res.json()).toMatchObject({ code: "NODE_NOT_FOUND" });
      }
    }
    expect(called()).toBe(0);
  });

  it("restarts no CloudNet that was not confirmed", async () => {
    for (const body of [{}, { restart: false }, { restart: "true" }]) {
      const connect = await call(CHANGES.connect, f.users.manager, node, body);
      expect([connect.status, (await connect.json()).code]).toEqual([400, "CLUSTER_RESTART_UNCONFIRMED"]);
      const standalone = await call(CHANGES.standalone, f.users.manager, node, { action: "standalone", ...body });
      expect([standalone.status, (await standalone.json()).code]).toEqual([400, "CLUSTER_RESTART_UNCONFIRMED"]);
    }
    expect(called()).toBe(0);
  });

  it("takes only what it knows", async () => {
    for (const body of [{}, { action: "start" }, { action: "start", wait: "no" }, { action: "drain" }, [], "x"]) {
      expect((await call(CHANGES.remove, f.users.manager, node, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const body of [{}, { action: "remove" }, [1], { action: "dismiss" }, { action: "dismiss", job: { $ne: "" } }]) expect((await call(CHANGES.apply, f.users.manager, node, body)).status).toBe(400);
    expect(called()).toBe(0);
    await call(CHANGES.endpoint, f.users.manager, node, { host: null });
    expect(calls.setNodeEndpoint).toHaveBeenCalledWith(f.id, node, f.users.manager, null);
    calls.sayToJob.mockResolvedValue(false);
    const late = await call(CHANGES.now, f.users.manager);
    expect([late.status, (await late.json()).code]).toEqual([409, "CLUSTER_NOT_REMOVING"]);
  });
});

describe("seeing a network's cluster", () => {
  it("is for every member; addresses only for who manages nodes", async () => {
    const { NodeModel } = await import("@/lib/db/models/node");
    await NodeModel.updateOne({ _id: node }, { $set: { seenAddress: "203.0.113.7" } });
    const { GET } = await import("@/app/api/networks/[key]/cluster/route");
    const get = async (user: string) => callRoute(GET, { method: "GET", user, params: { key: f.key } });
    expect((await get(f.users.outsider)).status).toBe(404);
    const seen = await get(f.users.viewer);
    expect(seen.headers.get("cache-control")).toBe("no-store");
    expect(await seen.text()).not.toContain("203.0.113.7");
    expect((await (await get(f.users.manager)).json()).nodes).toEqual([
      expect.objectContaining({ id: node, link: "alone", endpoint: { host: "203.0.113.7", port: 51820, set: false } }),
    ]);
  });
});
