import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import type { NetworkState } from "@/lib/networks/state-types";
import { PLAYER_IP, saidPlayer, saidService, SECRET, serviceId } from "./cloudnet-samples";
import { FakeCluster, until } from "./fake-cluster";
import { activeCloudnetNode, callRoute, cookieFor, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The live state of a network over the panel's API: for its members, each
// with what their role may see, and for nobody else; an open stream ends
// with the login and the right it was opened with. And the overview of all
// networks, which says nothing of what is in one but how much.

const cluster = vi.hoisted(() => ({ now: null as unknown as import("./fake-cluster").FakeCluster }));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>();
  return {
    ...real,
    cloudnetRest: (nodeId: string, call: unknown) => cluster.now.rest(nodeId, call),
    cloudnetHostMetrics: (nodeId: string) => cluster.now.metrics(nodeId),
  };
});
/** How often the right to an open stream was looked at, and was there. */
const checks = vi.hoisted(() => ({ held: 0 }));
vi.mock("@/lib/networks/network-access", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/networks/network-access")>();
  return {
    ...real,
    assertStillHolding: async (...args: Parameters<typeof real.assertStillHolding>) => {
      const access = await real.assertStillHolding(...args);
      checks.held += 1;
      return access;
    },
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: (nodeId: string) => cluster.now.isOnline(nodeId) };
});

setUpNetworkDb();

let state: typeof import("@/app/api/networks/[key]/state/route");
let stream: typeof import("@/app/api/networks/[key]/state/stream/route");
let states: typeof import("@/lib/networks/network-state");
let presence: typeof import("@/lib/nodes/presence");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let f: NetworkFixture;
let node: string;
const open: AbortController[] = [];

beforeAll(async () => {
  state = await import("@/app/api/networks/[key]/state/route");
  stream = await import("@/app/api/networks/[key]/state/stream/route");
  states = await import("@/lib/networks/network-state");
  presence = await import("@/lib/nodes/presence");
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ UserModel } = await import("@/lib/db/models/user"));
});

const proxy = serviceId("Proxy", { environment: "VELOCITY" });
beforeEach(async () => {
  states.forgetNetworkStates();
  checks.held = 0;
  (await import("@/lib/networks/cloudnet-client")).forgetCloudnetIdentities();
  cluster.now = new FakeCluster();
  f = await networkFixture();
  node = await activeCloudnetNode(f.id, "vm-a");
  cluster.now.add(node, "Node-1");
  cluster.now.services = [saidService("Lobby", { port: 45123 }), saidService("Proxy", { environment: "VELOCITY", port: 25565 })];
  cluster.now.players = [saidPlayer(1, "Steve", proxy, serviceId("Lobby"))];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const one of open.splice(0)) one.abort();
  states.forgetNetworkStates();
});

const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
const HIDDEN = [SECRET, PLAYER_IP, "10.1.2.3", "10.99.0.1", "DB_PASSWORD"];

describe.each([
  ["the state", () => state.GET],
  ["its stream", () => stream.GET],
])("%s", (_what, handler) => {
  const get = (user: string | null, key = f.key) =>
    callRoute(handler(), { method: "GET", user, params: { key }, url: `/api/networks/${key}/state` });

  it("is for the members of the network only: a global admin is told that there is none", async () => {
    expect((await get(null)).status).toBe(401);
    for (const user of [f.users.outsider, f.users.superadmin]) {
      const res = await get(user);
      expect([res.status, (await res.json()).code]).toEqual([404, "NETWORK_NOT_FOUND"]);
    }
    expect((await get(f.users.owner, "no-such-network")).status).toBe(404);
    expect(cluster.now.asked).toEqual([]);
  });
});

describe("GET the state", () => {
  const read = async (user: string) => {
    const res = await callRoute(state.GET, { method: "GET", user, params: { key: f.key } });
    expect([res.status, res.headers.get("cache-control")]).toEqual([200, "no-store"]);
    return (await res.json()) as NetworkState;
  };

  it("is the whole state for who may act on the services, and nothing that is secret", async () => {
    const got = await read(f.users.manager);
    expect(got).toMatchObject({ stale: false, bridge: true, nodes: [{ id: node }], players: [{ name: "Steve" }] });
    expect(got.services.map((s) => s.port)).toEqual([45123, 25565]);
    for (const hidden of HIDDEN) expect(JSON.stringify(got)).not.toContain(hidden);
  });

  it("is without the ports for who may only look", async () => {
    const got = await read(f.users.viewer);
    expect(got.services.map((s) => [s.name, s.port, s.players])).toEqual([["Lobby-1", null, 2], ["Proxy-1", null, 2]]);
    expect(JSON.stringify(got)).not.toMatch(/45123|25565/);
    // What the others see stays as it was.
    expect((await read(f.users.owner)).services[0].port).toBe(45123);
  });
});

describe("the state's stream", () => {
  /** Opens it as a browser would and reads on until it ends. */
  async function watch(user: string) {
    const gone = new AbortController();
    open.push(gone);
    const req = new NextRequest(`http://localhost:3000/api/networks/${f.key}/state/stream`, {
      headers: { cookie: await cookieFor(user) },
      signal: gone.signal,
    });
    const res = await stream.GET(req, { params: Promise.resolve({ key: f.key }) });
    const got = { res, text: "", done: false, gone, states: () => statesIn(got.text) };
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got.text += decoder.decode(value, { stream: true });
      }
      got.done = true;
    })().catch(() => (got.done = true));
    await until(() => got.states().length > 0, "the first state");
    return got;
  }
  /** The messages without a name: each one a whole state. */
  const statesIn = (text: string) =>
    text.split("\n\n").flatMap((part) => (part.startsWith("data: ") ? [JSON.parse(part.slice(6)) as NetworkState] : []));
  const services = () => cluster.now.asked.filter((one) => one.endsWith("/service")).length;

  it("sends the state, and each new one after it, as the member may see it", async () => {
    fakeTimers();
    const viewer = await watch(f.users.viewer);
    const manager = await watch(f.users.manager);
    expect(viewer.res.headers.get("content-type")).toContain("text/event-stream");
    cluster.now.services = [saidService("Lobby", { port: 45123 }), saidService("Lobby", { number: 2, port: 45124 })];
    await vi.advanceTimersByTimeAsync(states.STATE_POLL_MS);
    await until(() => viewer.states().length === 2 && manager.states().length === 2, "the second state");
    expect(viewer.states()[1].services.map((s) => [s.name, s.port])).toEqual([["Lobby-1", null], ["Lobby-2", null]]);
    expect(manager.states()[1].services.map((s) => s.port)).toEqual([45123, 45124]);
    expect(viewer.text).not.toMatch(/45123|45124/);
    for (const hidden of HIDDEN) expect(manager.text).not.toContain(hidden);
    // One read for both.
    expect(services()).toBe(2);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["the member was removed", () => NetworkModel.updateOne({ _id: f.id }, { $pull: { members: { userId: f.users.viewer } } })],
    ["the network is gone", () => NetworkModel.deleteOne({ _id: f.id })],
    ["the account was disabled", () => UserModel.updateOne({ _id: f.users.viewer }, { $set: { enabled: false } })],
  ])("ends within 30 s when %s, and nothing is asked any more", async (_why, lose) => {
    fakeTimers();
    const viewer = await watch(f.users.viewer);
    await lose();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => viewer.done, "the end");
    expect(viewer.text).toContain('event: end\ndata: {"reason":"access"}\n\n');
    await new Promise((resolve) => setImmediate(resolve));
    const before = services();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(services() - before).toBeLessThanOrEqual(1);
  });

  it("shows what the role allows now, not what it did when the stream was opened", async () => {
    fakeTimers();
    const manager = await watch(f.users.manager);
    expect(manager.states()[0].services[0].port).toBe(45123);
    await NetworkModel.updateOne({ _id: f.id, "members.role": "manager" }, { $set: { "members.$.role": "viewer" } });
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => checks.held === 1, "the look at the right");
    const seen = manager.states().length;
    // Lobby-1 changes, so that the next state is another one.
    cluster.now.services = [saidService("Lobby", { number: 2, port: 45124 })];
    await vi.advanceTimersByTimeAsync(2 * states.STATE_POLL_MS);
    await until(() => manager.states().length > seen && manager.states().at(-1)!.services[0].name === "Lobby-2", "the next state");
    expect(manager.states().at(-1)!.services[0].port).toBeNull();
    expect(manager.text).not.toContain("45124");
    expect(manager.done).toBe(false);
  });

  it("ends with its login", async () => {
    vi.stubEnv("JWT_ACCESS_TTL", "1m");
    fakeTimers();
    const viewer = await watch(f.users.viewer);
    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => checks.held === 1, "the look at the right");
    await vi.advanceTimersByTimeAsync(27_000);
    expect(viewer.text).not.toContain("event: end");
    await vi.advanceTimersByTimeAsync(3_000);
    await until(() => viewer.done, "the end");
    expect(viewer.text).toContain('event: end\ndata: {"reason":"login"}\n\n');
  });

  it("is one of ten at most per user and network: one more ends the oldest", async () => {
    const all: Awaited<ReturnType<typeof watch>>[] = [];
    for (let i = 0; i < 11; i++) all.push(await watch(f.users.viewer));
    await until(() => all[0].done, "the end of the oldest");
    expect(all[0].text).toContain('event: end\ndata: {"reason":"replaced"}\n\n');
    expect(all.slice(1).some((one) => one.done)).toBe(false);
  });
});

describe("followNetworkNodes", () => {
  it("reads a network when one of its nodes connects, so that its last state is known when it goes", async () => {
    vi.spyOn(presence, "onNodeConnected");
    const stop = states.followNetworkNodes();
    try {
      presence.freshSession(node);
      presence.connected(node, "cloudnet");
      await until(() => globalThis.aetheraNetworkStates?.get(f.id)?.known.state.readAt != null, "the read");
      cluster.now.online.delete(node);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 60_000);
      expect(await states.getNetworkState(f.id)).toMatchObject({ stale: true, services: [{ name: "Lobby-1" }, { name: "Proxy-1" }] });
    } finally {
      stop();
      presence.forgetAll();
    }
  });
});

describe("getNetworksOverview", () => {
  it("is every network with its nodes and their connection, and no more of what is in it than how much", async () => {
    const other = await networkFixture();
    const away = await activeCloudnetNode(other.id, "vm-b");
    const seen = new Date("2026-12-01T10:00:00Z");
    await NodeModel.updateOne({ _id: away }, { $set: { lastSeenAt: seen } });
    await states.getNetworkState(f.id);
    const asked = cluster.now.asked.length;
    const overview = await states.getNetworksOverview();
    const of = (id: string) => overview.find((network) => network.id === id);
    expect(overview).toHaveLength(2);
    expect(of(f.id)).toEqual({
      id: f.id,
      key: f.key,
      name: "Lobby net",
      // As many as the network's own pages say.
      players: 1,
      old: false,
      nodes: [{ id: node, name: "vm-a", connected: true, disconnectedSince: null, cloudnetAlive: true, local: false, services: 2, old: false }],
    });
    expect(of(other.id)).toMatchObject({
      players: null,
      nodes: [{ id: away, connected: false, disconnectedSince: seen.getTime(), services: null }],
    });
    for (const hidden of ["Steve", "Lobby-1", "Proxy", "45123", ...HIDDEN]) expect(JSON.stringify(overview)).not.toContain(hidden);
    // It asks no node.
    expect(cluster.now.asked.length).toBe(asked);
  });

  it("says which of its numbers are only the last that were known", async () => {
    await states.getNetworkState(f.id);
    const first = async () => (await states.getNetworksOverview())[0];
    // The runner went since the state was read.
    cluster.now.online.delete(node);
    expect(await first()).toMatchObject({ old: false, nodes: [{ connected: false, services: 2, old: true }] });
    globalThis.aetheraNetworkStates!.get(f.id)!.readAt = 0;
    await states.getNetworkState(f.id);
    expect(await first()).toMatchObject({ old: true, players: 1, nodes: [{ connected: false, services: 2, old: true }] });
    // The runner is back, its CloudNet is not.
    cluster.now.online.add(node);
    cluster.now.down.add(node);
    globalThis.aetheraNetworkStates!.get(f.id)!.readAt = 0;
    await states.getNetworkState(f.id);
    expect(await first()).toMatchObject({ old: true, nodes: [{ connected: true, cloudnetAlive: false, services: 2, old: true }] });
  });

  it("leaves out a revoked node", async () => {
    await NodeModel.updateOne({ _id: node }, { $set: { state: "revoked" } });
    expect((await states.getNetworksOverview())[0].nodes).toEqual([]);
  });
});
