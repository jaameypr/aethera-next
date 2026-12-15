import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import type { NetworkState } from "@/lib/networks/state-types";
import { PLAYER_IP, saidPlayer, saidService, saidTask, SECRET, serviceId } from "./cloudnet-samples";
import { FakeCluster, json, until } from "./fake-cluster";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The live state of a network: read through any connected node of it, once
// at a time whoever looks, often while someone does and seldom else. What
// was known stays when nothing answers, and says that it is old.

const cluster = vi.hoisted(() => ({ now: null as unknown as import("./fake-cluster").FakeCluster }));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>();
  return {
    ...real,
    cloudnetRest: (nodeId: string, call: unknown) => cluster.now.rest(nodeId, call),
    cloudnetHostMetrics: (nodeId: string) => cluster.now.metrics(nodeId),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: (nodeId: string) => cluster.now.isOnline(nodeId) };
});

setUpNetworkDb();

let states: typeof import("@/lib/networks/network-state");
let client: typeof import("@/lib/networks/cloudnet-client");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let f: NetworkFixture;
let a: string;

beforeAll(async () => {
  states = await import("@/lib/networks/network-state");
  client = await import("@/lib/networks/cloudnet-client");
  ({ NodeModel } = await import("@/lib/db/models/node"));
  // One live node per network until clusters (#63): the state is written for more.
  await mongoose.connection.db!.collection("nodes").dropIndex("network_1").catch(() => {});
});

beforeEach(async () => {
  states.forgetNetworkStates();
  client.forgetCloudnetIdentities();
  cluster.now = new FakeCluster();
  f = await networkFixture();
  a = await activeCloudnetNode(f.id, "vm-a");
  cluster.now.add(a, "Node-1");
});
afterEach(() => {
  vi.useRealTimers();
  states.forgetNetworkStates();
});

const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
/** The reads of the services so far: one for each read of the state. */
const reads = () => cluster.now.asked.filter((one) => one.endsWith("/api/v3/service")).length;
const paths = () => cluster.now.asked.map((one) => one.split(" ")[1]);

async function second(name = "vm-b", cloudnetName = "Node-2"): Promise<string> {
  const id = await activeCloudnetNode(f.id, name);
  cluster.now.add(id, cloudnetName);
  return id;
}

describe("getNetworkState", () => {
  it("is the whole network: nodes, tasks, services and players", async () => {
    const b = await second();
    const proxy = serviceId("Proxy", { environment: "VELOCITY" });
    cluster.now.services = [saidService("Lobby", { node: "Node-2" }), saidService("Proxy", { environment: "VELOCITY" }), saidService("Alien", { node: "Node-9" })];
    cluster.now.tasks = [saidTask("Lobby"), saidTask("Proxy", { processConfiguration: { environment: "VELOCITY" } })];
    cluster.now.players = [saidPlayer(1, "Steve", proxy, serviceId("Lobby"))];
    cluster.now.draining.add("Node-2");
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ stale: false, problem: null, bridge: true });
    expect(state.readAt).toBeGreaterThan(Date.now() - 10_000);
    expect(state.services.map((s) => [s.name, s.kind, s.nodeId, s.cloudnetNode])).toEqual([
      ["Alien-1", "server", null, "Node-9"],
      ["Lobby-1", "server", b, "Node-2"],
      ["Proxy-1", "proxy", a, "Node-1"],
    ]);
    expect(state.tasks.map((t) => t.name)).toEqual(["Lobby", "Proxy"]);
    expect(state.players).toMatchObject([{ name: "Steve", proxy: "Proxy-1", server: "Lobby-1" }]);
    expect(state.nodes).toEqual([
      expect.objectContaining({ id: a, name: "vm-a", cloudnetNode: "Node-1", connected: true, disconnectedSince: null, draining: false, local: false }),
      expect.objectContaining({ id: b, name: "vm-b", cloudnetNode: "Node-2", connected: true, draining: true }),
    ]);
    expect(state.nodes[0].host).toEqual({
      cores: 4,
      load: [0.5, 0.4, 0.3],
      memory: { totalBytes: 8, availableBytes: 5 },
      disk: { totalBytes: 100, freeBytes: 60 },
    });
    const text = JSON.stringify(state);
    for (const hidden of [SECRET, PLAYER_IP, "10.99.0.1"]) expect(text).not.toContain(hidden);
  });

  it("is read once for everyone who asks at once, and again only when it is some seconds old", async () => {
    fakeTimers();
    const [one, two] = await Promise.all([states.getNetworkState(f.id), states.getNetworkState(f.id.toUpperCase())]);
    expect(one).toBe(two);
    await states.getNetworkState(f.id);
    expect(reads()).toBe(1);
    vi.setSystemTime(Date.now() + states.STATE_FRESH_MS);
    await states.getNetworkState(f.id);
    expect(reads()).toBe(2);
  });

  it("is nothing for what is no network, and says so where there is no node yet", async () => {
    expect(await states.getNetworkState("nope")).toMatchObject({ readAt: null, stale: true, nodes: [] });
    await NodeModel.updateMany({}, { $set: { state: "revoked" } });
    expect(await states.getNetworkState(f.id)).toMatchObject({ readAt: null, stale: true, problem: "NO_NODE", nodes: [] });
    expect(cluster.now.asked).toEqual([]);
    // Nobody watches it and there is nothing to read: nothing is kept.
    expect(globalThis.aetheraNetworkStates?.size).toBe(0);
  });

  it("does not wait for a node that does not answer", async () => {
    fakeTimers();
    await states.getNetworkState(f.id);
    cluster.now.instead.set("/api/v3/service", () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(states.STATE_FRESH_MS);
    const before = reads();
    const asked = states.getNetworkState(f.id);
    await until(() => reads() > before, "the question");
    await vi.advanceTimersByTimeAsync(states.STATE_WAIT_MS);
    const state = await asked;
    // Slow is not away: CloudNet answers nothing while it stops a service.
    expect(state).toMatchObject({ stale: false, problem: "TIMEOUT", nodes: [{ connected: true }] });
    expect(state.services).toHaveLength(1);
    // The question still hangs: no second one beside it.
    const again = states.getNetworkState(f.id);
    await vi.advanceTimersByTimeAsync(states.STATE_WAIT_MS);
    await again;
    expect(reads()).toBe(before + 1);
  });
});

describe("what CloudNet is asked", () => {
  const later = async (ms: number) => {
    cluster.now.asked.length = 0;
    vi.setSystemTime(Date.now() + ms);
    await states.getNetworkState(f.id);
    return paths();
  };
  const SERVICES = "/api/v3/service";
  const PLAYERS = "/api/v3/player/online+0";

  it("is one question after the other, never two at once: its REST API works on one thread", async () => {
    cluster.now.players = Array.from({ length: 60 }, (_, n) => saidPlayer(n + 1, `P${n + 1}`, serviceId("Proxy"), serviceId("Lobby")));
    await Promise.all([states.getNetworkState(f.id), states.getNetworkState(f.id)]);
    expect(cluster.now.asked.length).toBeGreaterThan(5);
    expect(cluster.now.busiest).toBe(1);
  });

  it("is the services and players each time, and the rest now and then", async () => {
    fakeTimers();
    await states.getNetworkState(f.id);
    expect(await later(5_000)).toEqual([SERVICES, PLAYERS]);
    expect(await later(5_000)).toEqual([SERVICES, PLAYERS]);
    expect(await later(30_000)).toEqual([SERVICES, "/api/v3/task", "/api/v3/cluster", PLAYERS]);
  });

  it("is another node's own name once: the one that answers speaks for the cluster", async () => {
    fakeTimers();
    const b = await second();
    const state = await states.getNetworkState(f.id);
    expect(state.nodes.map((node) => [node.id, node.cloudnetNode])).toEqual([[a, "Node-1"], [b, "Node-2"]]);
    expect(cluster.now.asked.filter((one) => one.startsWith(b))).toEqual([`${b} /api/v3/node`]);
    await later(5_000);
    await later(30_000);
    expect(cluster.now.asked.filter((one) => one.startsWith(b))).toEqual([]);
    expect((await states.getNetworkState(f.id)).nodes[1].cloudnetNode).toBe("Node-2");
  });

  it("is not the players while the Bridge module is missing, but for a look now and then", async () => {
    fakeTimers();
    cluster.now.bridge = false;
    await states.getNetworkState(f.id);
    expect(await later(5_000)).toEqual([SERVICES]);
    cluster.now.bridge = true;
    expect(await later(30_000)).toContain(PLAYERS);
    expect(await states.getNetworkState(f.id)).toMatchObject({ bridge: true, players: [] });
  });
});

describe("the static services", () => {
  const survival = (number = 1) => saidService("Survival", { number, isStatic: true });
  const seenLater = async () => {
    vi.setSystemTime(Date.now() + 60_000);
    return states.getNetworkState(f.id);
  };
  beforeEach(() => {
    cluster.now.services = [saidService("Lobby"), survival()];
    cluster.now.tasks = [saidTask("Lobby"), saidTask("Survival", { staticServices: true })];
  });

  it("are remembered by the read itself: one nobody ever looked at is still there when its node has restarted", async () => {
    fakeTimers();
    expect((await states.getNetworkState(f.id)).remembered).toEqual([]);
    // After a restart CloudNet's list is empty.
    cluster.now.services = [];
    const state = await seenLater();
    expect([state.services, state.remembered]).toEqual([[], [{ name: "Survival-1", task: "Survival", nodeId: a }]]);
    const { listNetworkServices } = await import("@/lib/networks/service-view");
    const { services } = await listNetworkServices({ id: f.id, permissions: new Set() });
    expect(services.map((s) => [s.name, s.listed, s.phase])).toEqual([["Survival-1", false, "stopped"]]);
    cluster.now.services = [survival()];
    expect((await seenLater()).remembered).toEqual([]);
  });

  it("are remembered across a restart of the panel, also while no node answers", async () => {
    await states.getNetworkState(f.id);
    states.forgetNetworkStates();
    cluster.now.down.add(a);
    expect(await states.getNetworkState(f.id)).toMatchObject({ readAt: null, services: [], remembered: [{ name: "Survival-1" }] });
  });

  it("are written once, not with every read", async () => {
    const { NetworkServiceModel } = await import("@/lib/db/models/network-service");
    const write = vi.spyOn(NetworkServiceModel, "bulkWrite");
    fakeTimers();
    await states.getNetworkState(f.id);
    for (let i = 0; i < 3; i++) await seenLater();
    expect([reads(), write.mock.calls.length]).toEqual([4, 1]);
    write.mockRestore();
  });

  it("do not keep the state from being told when they cannot be written", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { NetworkServiceModel } = await import("@/lib/db/models/network-service");
    const write = vi.spyOn(NetworkServiceModel, "bulkWrite").mockRejectedValue(new Error("the database is full"));
    expect(await states.getNetworkState(f.id)).toMatchObject({ stale: false, problem: null, services: [{ name: "Lobby-1" }, { name: "Survival-1" }] });
    write.mockRestore();
    warn.mockRestore();
  });
});

describe("a network that does not answer", () => {
  it("is asked through the next connected node, and through the one that answered from then on", async () => {
    const b = await second();
    cluster.now.down.add(a);
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ stale: false, problem: null });
    expect(state.services).toHaveLength(1);
    fakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    cluster.now.asked.length = 0;
    await states.getNetworkState(f.id);
    expect(cluster.now.asked.filter((one) => one.endsWith("/api/v3/service"))).toEqual([`${b} /api/v3/service`]);
  });

  it("says why before anything is known of it: after a start of the panel nothing is", async () => {
    cluster.now.down.add(a);
    expect(await states.getNetworkState(f.id)).toMatchObject({
      readAt: null, stale: true, problem: "CLOUDNET_UNREACHABLE", bridge: null, services: [], tasks: [], players: null,
      // Its machine still answers.
      nodes: [{ id: a, connected: true, cloudnetNode: null, host: { cores: 4 } }],
    });
  });

  it("keeps the last known state, stale, and since when its node is away", async () => {
    fakeTimers();
    cluster.now.players = [saidPlayer(1, "Steve", serviceId("Proxy", { environment: "VELOCITY" }), serviceId("Lobby"))];
    const before = await states.getNetworkState(f.id);
    const seen = new Date(Date.now() - 42_000);
    await NodeModel.updateOne({ _id: a }, { $set: { lastSeenAt: seen } });
    cluster.now.online.delete(a);
    vi.setSystemTime(Date.now() + 60_000);
    const after = await states.getNetworkState(f.id);
    expect(after).toEqual({
      ...before,
      stale: true,
      problem: "HOST_UNREACHABLE",
      nodes: [{ ...before.nodes[0], connected: false, disconnectedSince: seen.getTime() }],
    });
    expect(after.services).toHaveLength(1);
    expect(after.players).toHaveLength(1);
    // Nothing was sent to a node that is not there.
    expect(reads()).toBe(1);

    cluster.now.online.add(a);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await states.getNetworkState(f.id)).toMatchObject({ stale: false, problem: null, nodes: [{ connected: true, disconnectedSince: null }] });
  });

  it("shows a cluster with one node away as the others see it", async () => {
    const b = await second();
    cluster.now.services = [saidService("Lobby", { node: "Node-2" })];
    await states.getNetworkState(f.id);
    cluster.now.online.delete(b);
    fakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ stale: false, problem: null });
    expect(state.nodes.map((n) => [n.name, n.connected, n.cloudnetNode])).toEqual([["vm-a", true, "Node-1"], ["vm-b", false, "Node-2"]]);
    expect(state.services[0].nodeId).toBe(b);
  });

  it("keeps what was known of a part that fails, and names the problem", async () => {
    await states.getNetworkState(f.id);
    cluster.now.instead.set("/api/v3/task", () => json({ title: "Boom" }, 500));
    cluster.now.instead.set("/api/v3/cluster", () => json({ other: 1 }));
    cluster.now.services = [saidService("Lobby"), saidService("Lobby", { number: 2 })];
    fakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ stale: false, problem: "CLOUDNET_ANSWER" });
    expect([state.tasks.length, state.services.length]).toEqual([1, 2]);
    expect(state.nodes[0].cloudnetNode).toBe("Node-1");
  });

  it("never lets a failure of the panel's own database out, or a text of it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const find = vi.spyOn(NodeModel, "find").mockImplementation(() => {
      throw new Error("mongodb://user:secret@db is down");
    });
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ stale: true, problem: "FAILED" });
    expect(JSON.stringify(state)).not.toContain("secret");
    find.mockRestore();
    warn.mockRestore();
  });
});

describe("the Bridge module", () => {
  it("is missing when the players' endpoint is not there: lifecycles only", async () => {
    cluster.now.bridge = false;
    cluster.now.services = [saidService("Lobby", { properties: {} })];
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ bridge: false, players: null, problem: null });
    expect(state.services[0]).toMatchObject({ phase: "running", players: null, maxPlayers: null });
  });

  it("is not known while the players cannot be read: then the services say whether it is there", async () => {
    cluster.now.instead.set("/api/v3/player/online", () => json({ title: "Boom" }, 500));
    const state = await states.getNetworkState(f.id);
    expect(state).toMatchObject({ bridge: null, players: null, problem: "CLOUDNET_ANSWER" });
    expect(state.services[0]).toMatchObject({ phase: "running", players: 2 });
  });
});

describe("the players", () => {
  const proxy = serviceId("Proxy", { environment: "VELOCITY" });
  const lobby = serviceId("Lobby");
  const crowd = (count: number) => Array.from({ length: count }, (_, n) => saidPlayer(n + 1, `P${n + 1}`, proxy, lobby));
  const pages = () => paths().filter((path) => path.startsWith("/api/v3/player/online"));

  it("come page by page, 25 at a time, and each once", async () => {
    cluster.now.players = [...crowd(60), saidPlayer(1, "P1", proxy, lobby)];
    const { players } = await states.getNetworkState(f.id);
    expect(players!.map((p) => p.name)).toEqual(Array.from({ length: 60 }, (_, n) => `P${n + 1}`));
    expect(pages()).toEqual(["+0", "+25", "+50"].map((offset) => `/api/v3/player/online${offset}`));
  });

  it("are read up to a number, and the fuller the network, the less often", async () => {
    fakeTimers();
    cluster.now.players = crowd(700);
    expect((await states.getNetworkState(f.id)).players).toHaveLength(500);
    expect(pages()).toHaveLength(20);
    vi.setSystemTime(Date.now() + 10_000);
    cluster.now.players = crowd(3);
    expect((await states.getNetworkState(f.id)).players).toHaveLength(500);
    expect(pages()).toHaveLength(20);
    vi.setSystemTime(Date.now() + 10_000);
    expect((await states.getNetworkState(f.id)).players).toHaveLength(3);
  });
});

describe("watchNetworkState", () => {
  const watch = (): { states: NetworkState[]; stop: () => void } => {
    const got: NetworkState[] = [];
    return { states: got, stop: states.watchNetworkState(f.id, (state) => got.push(state)) };
  };

  it("tells a new state every few seconds, from one read for everyone who watches", async () => {
    fakeTimers();
    const one = watch();
    const two = watch();
    await until(() => one.states.length === 1 && two.states.length === 1, "the first state");
    expect(reads()).toBe(1);
    cluster.now.services = [saidService("Lobby"), saidService("Lobby", { number: 2 })];
    await vi.advanceTimersByTimeAsync(states.STATE_POLL_MS);
    await until(() => one.states.length === 2, "the second state");
    expect(one.states[1].services.map((s) => s.name)).toEqual(["Lobby-1", "Lobby-2"]);
    expect(two.states[1]).toBe(one.states[1]);
    expect(reads()).toBe(2);
    // Whoever comes later has the state so far at once.
    expect(watch().states).toHaveLength(1);
    expect(reads()).toBe(2);
  });

  it("asks one question at a time, also when pages are opened and closed while one hangs", async () => {
    fakeTimers();
    let answer!: () => void;
    cluster.now.instead.set("/api/v3/service", () => new Promise((resolve) => (answer = () => resolve(json({ services: [] })))));
    for (let i = 0; i < 5; i++) watch().stop();
    const last = watch();
    await until(() => reads() === 1, "the question");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([reads(), cluster.now.busiest]).toEqual([1, 1]);
    answer();
    await until(() => last.states.length === 1, "the state");
  });

  it("asks seldom once nobody watches, and keeps the last known state fresh enough to show", async () => {
    fakeTimers();
    const one = watch();
    await until(() => one.states.length === 1, "the first state");
    one.stop();
    one.stop();
    await vi.advanceTimersByTimeAsync(states.STATE_SLOW_MS - 1000);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => reads() === 2, "the slow read");
    expect(one.states).toHaveLength(1);
  });

  it("lets go of a network that is gone", async () => {
    fakeTimers();
    const one = watch();
    await until(() => one.states.length === 1, "the first state");
    await NodeModel.deleteMany({});
    await vi.advanceTimersByTimeAsync(states.STATE_POLL_MS);
    await until(() => one.states.length === 2, "the second state");
    expect(one.states[1]).toMatchObject({ nodes: [], services: [], problem: "NO_NODE" });
    one.stop();
    expect(globalThis.aetheraNetworkStates?.size).toBe(0);
  });

  it("goes on for the others when one listener fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    states.watchNetworkState(f.id, () => {
      throw new Error("a broken page");
    });
    const one = watch();
    await until(() => one.states.length === 1, "the state");
    warn.mockRestore();
  });
});

describe("serviceOf", () => {
  it("is the service of this network and its node", async () => {
    const b = await second();
    cluster.now.services = [saidService("Lobby", { node: "Node-2" })];
    expect(await states.serviceOf(f.id, "Lobby-1")).toMatchObject({ service: { name: "Lobby-1", nodeId: b }, nodeId: b });
  });

  it("is nothing for one that is not there, nor for one of another network", async () => {
    const other = await networkFixture();
    expect(await states.serviceOf(f.id, "Lobby-2")).toBeNull();
    expect(await states.serviceOf(f.id, "__proto__")).toBeNull();
    await expect(states.serviceOf(other.id, "Lobby-1")).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
  });

  it("does not say that a service is not there while CloudNet takes long", async () => {
    fakeTimers();
    await states.getNetworkState(f.id);
    cluster.now.instead.set("/api/v3/service", () => new Promise(() => {}));
    vi.setSystemTime(Date.now() + 60_000);
    const asked = Promise.all([states.serviceOf(f.id, "Lobby-1"), expect(states.serviceOf(f.id, "New-1")).rejects.toMatchObject({ code: "HOST_UNREACHABLE" })]);
    await vi.advanceTimersByTimeAsync(states.STATE_WAIT_MS);
    expect((await asked)[0]).toMatchObject({ nodeId: a });
  });

  it("names another connected node while its own is away, and throws when none is", async () => {
    const b = await second();
    cluster.now.services = [saidService("Lobby", { node: "Node-2" })];
    await states.getNetworkState(f.id);
    cluster.now.online.delete(b);
    fakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    expect(await states.serviceOf(f.id, "Lobby-1")).toMatchObject({ service: { nodeId: b }, nodeId: a });
    cluster.now.online.delete(a);
    vi.setSystemTime(Date.now() + 60_000);
    await expect(states.serviceOf(f.id, "Lobby-1")).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
  });
});
