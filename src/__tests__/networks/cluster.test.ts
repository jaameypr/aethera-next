import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import type { ClusterConfigSpec, WireguardSpec } from "@/host/protocol/cluster";
import type { NetworkState } from "@/lib/networks/state-types";
import { CLOUDNET_FUNCTIONS } from "@/lib/nodes/install-cloudnet";
import { FakeVms, type Vm } from "./fake-vms";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import type { NodeClusterState } from "@/lib/db/models/node";

// A network's nodes as one cluster (#63): how one joins, is connected again
// and leaves, how a revoked one is shut out, and how one that came apart is
// seen and healed. The machines are faked (fake-vms.ts); the orders to them
// are the ones the panel sends, checked as a node checks them.

const world = vi.hoisted(() => ({
  now: null as unknown as import("./fake-vms").FakeVms,
  hooks: [] as { hook: (nodeId: string) => unknown; roles: readonly string[] }[],
}));
vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>()),
  cloudnetRest: (id: string, call: unknown) => world.now.rest(id, call),
  cloudnetHostMetrics: async () => ({ cores: 1, load: [0, 0, 0], memory: { total: 1, available: 1 }, disk: { total: 1, free: 1 }, uptimeSeconds: 1 }),
  nodeClusterStatus: (id: string) => world.now.status(id),
  setNodeClusterConfig: (id: string, spec: ClusterConfigSpec | null) => world.now.config(id, spec),
  stopNodeCloudnet: (id: string) => world.now.stop(id),
}));
// Which Docker the panel runs in: what says whether a node is on its own machine.
const docker = vi.hoisted(() => ({ engine: "engine-one" as string | null }));
vi.mock("@/lib/hosts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hosts")>()),
  panelEngineId: async () => docker.engine,
}));
// Who is a peer is checked where the order is given, so that part is the panel's own.
vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: async (id: string, type: string, args: unknown) => {
    if (type !== "cloudnet.wireguard") throw new Error(`No order ${type} is expected here`);
    return world.now.wireguardOrder(id, args);
  },
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => world.now.isOnline(id),
  onNodeConnected: (hook: (nodeId: string) => unknown, { roles = ["servers"] }: { roles?: readonly string[] } = {}) => {
    const entry = { hook, roles };
    world.hooks.push(entry);
    return () => void world.hooks.splice(world.hooks.indexOf(entry), 1);
  },
}));

setUpNetworkDb();

let connect: typeof import("@/lib/networks/cluster-connect");
let remove: typeof import("@/lib/networks/cluster-remove");
let jobs: typeof import("@/lib/networks/cluster-job");
let view: typeof import("@/lib/networks/cluster-view");
let members: typeof import("@/lib/networks/cluster-members");
let states: typeof import("@/lib/networks/network-state");
let shut: typeof import("@/lib/networks/cluster-shut-out");
let cloudnet: typeof import("@/lib/networks/cluster-cloudnet");
let nodes: typeof import("@/lib/nodes/node.service");
let service: typeof import("@/lib/nodes/cloudnet.service");
let client: typeof import("@/lib/networks/cloudnet-client");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let f: NetworkFixture;
let actor: string;
let made = 0;

beforeAll(async () => {
  connect = await import("@/lib/networks/cluster-connect");
  remove = await import("@/lib/networks/cluster-remove");
  jobs = await import("@/lib/networks/cluster-job");
  view = await import("@/lib/networks/cluster-view");
  members = await import("@/lib/networks/cluster-members");
  states = await import("@/lib/networks/network-state");
  shut = await import("@/lib/networks/cluster-shut-out");
  cloudnet = await import("@/lib/networks/cluster-cloudnet");
  nodes = await import("@/lib/nodes/node.service");
  service = await import("@/lib/nodes/cloudnet.service");
  client = await import("@/lib/networks/cloudnet-client");
  ({ NodeModel } = await import("@/lib/db/models/node"));
  ({ NetworkModel } = await import("@/lib/db/models/network"));
  ({ UserModel } = await import("@/lib/db/models/user"));
});

/** How long the panel really waits for a CloudNet that restarts. */
let realBackMs = 0;

beforeEach(async () => {
  realBackMs ||= members.CLUSTER_WAITS.backMs;
  Object.assign(members.CLUSTER_WAITS, { pollMs: 5, handshakeMs: 60, backMs: 60, wholeMs: 60, stopMs: 60 });
  cloudnet.LIVE.waitMs = 1;
  shut.SHUT_OUT.againMs = 10;
  shut.forgetShutOuts();
  service.forgetHelperLocks();
  world.hooks.length = 0;
  states.forgetNetworkStates();
  client.forgetCloudnetIdentities();
  globalThis.aetheraClustersSeen?.clear();
  world.now = new FakeVms();
  made = 0;
  f = await networkFixture();
  actor = f.users.admin;
  await mayManage(actor, true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await shut.shutOutsDone();
  shut.forgetShutOuts();
  vi.restoreAllMocks();
  states.forgetNetworkStates();
});

const mayManage = (userId: string, may: boolean) =>
  UserModel.updateOne({ _id: userId }, { $set: { permissions: may ? [{ name: "nodes.manage", allow: true }] : [] } });

/** An enrolled node of a network with its machine; the first made is the first enrolled. */
async function vm(name: string, networkId = f.id): Promise<Vm> {
  const id = await activeCloudnetNode(networkId, name);
  made += 1;
  await NodeModel.updateOne(
    { _id: id },
    { $set: { seenAddress: `::ffff:203.0.113.${made}`, enrolledAt: new Date(1_790_000_000_000 + made * 1000) } },
  );
  return world.now.add(id, `Node-${made}`);
}

type Doc = { state: string; cluster?: { state: string; address: string; outdated: boolean; cloudnetId: string } };
const nodeDoc = async (one: Vm) => (await NodeModel.findById(one.id).lean()) as unknown as Doc;
const jobOf = async (networkId = f.id) => (await NetworkModel.findById(networkId).lean())!.cluster!.job!;
const rangeOf = async (networkId = f.id) => (await NetworkModel.findById(networkId).lean())!.cluster!.range!;

async function join(one: Vm) {
  await connect.connectNode(f.id, one.id, actor);
  await jobs.jobDone(f.id);
  return jobOf();
}
async function cluster(...names: string[]): Promise<Vm[]> {
  const all: Vm[] = [];
  for (const name of names) all.push(await vm(name));
  for (const one of all.slice(1)) expect(await join(one)).toMatchObject({ state: "done", error: null });
  return all;
}
const changes = () => world.now.orders.filter((o) => ["wireguard", "keep", "config", "stop"].includes(o.what));
const log = async () =>
  (await mongoose.connection.db!.collection("projectlogs").find({ projectKey: `_network:${f.id}` }).sort({ _id: 1 }).toArray())
    .filter((entry) => entry.action !== "NETWORK_CREATED")
    .map((entry) => [entry.action, entry.details.result ?? "done", entry.details.nodeName]);
const removals = () =>
  mongoose.connection.db!.collection("projectlogs").find({ projectKey: `_network:${f.id}`, action: "NETWORK_NODE_REMOVED" }).sort({ _id: 1 }).toArray();
/** The two do not see each other any more, as after a long cut between them. */
const part = (a: Vm, b: Vm) => world.now.mend(a, b);
/** The tab, asked now and not as it was a moment ago. */
async function tab(manage = true) {
  globalThis.aetheraClustersSeen?.clear();
  return view.clusterView(f.id, { manage });
}
const keys = (one: Vm) => one.wireguard!.peers.map((p) => p.publicKey).sort();

describe("a CloudNet that restarts", () => {
  it("is waited for longer than its unit may take to end it, and a start on top", () => {
    const unit = /\nTimeoutStopSec=(\d+)\n/.exec(CLOUDNET_FUNCTIONS.slice(CLOUDNET_FUNCTIONS.indexOf("CLOUDNET_CONFIG_PROCESSTERMINATIONTIMEOUTSECONDS")))!;
    expect(realBackMs).toBeGreaterThanOrEqual((30 + Number(unit[1]) + 60) * 1000);
  });
});

describe("the second node of a network", () => {
  it("is connected: a range, keys, the tunnel, and only then CloudNet, the first node's before its own", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    const runs = [a.run!.startedAt, b.run!.startedAt];
    expect(await join(b)).toMatchObject({ kind: "connect", nodeName: "vm-b", step: "whole", state: "done", error: null });

    const range = await rangeOf();
    const [at, to] = [a, b].map((one) => one.wireguard!);
    expect([at.address, to.address]).toEqual([range.replace(".0/24", ".1"), range.replace(".0/24", ".2")]);
    // Each has the other as its one peer: its key, where the panel saw it, and one address.
    expect(at.peers).toEqual([{ publicKey: b.key, host: "203.0.113.2", port: 51820, address: to.address }]);
    expect(to.peers).toEqual([{ publicKey: a.key, host: "203.0.113.1", port: 51820, address: at.address }]);

    // The tunnels stood before any CloudNet was touched, and the first node ran again before the second connected.
    expect(changes().map((o) => [o.node === a.id ? "a" : "b", o.what]).slice(-2)).toEqual([["a", "config"], ["b", "config"]]);
    expect(changes().slice(0, 2).map((o) => o.what)).toEqual(["wireguard", "wireguard"]);
    expect(changes()).toHaveLength(4);
    expect(a.run!.startedAt).toBeGreaterThan(runs[0]);
    expect(b.run!.startedAt).toBeGreaterThan(a.run!.startedAt);
    expect([a.run!.listener, b.run!.listener]).toEqual([at.address, to.address]);
    expect(a.run!.connected.has(b) && b.run!.connected.has(a)).toBe(true);
    const { clusterId } = (await NetworkModel.findById(f.id).select("+clusterId").lean())!;
    expect([a.run!.clusterId, b.run!.clusterId]).toEqual([clusterId, clusterId]);

    expect((await nodeDoc(a)).cluster).toMatchObject({ state: "member", address: at.address, cloudnetId: "Node-1" });
    expect((await nodeDoc(b)).cluster).toMatchObject({ state: "member", address: to.address, cloudnetId: "Node-2" });
    expect(await log()).toEqual([["NETWORK_NODE_CONNECTED", "requested", "vm-b"], ["NETWORK_NODE_CONNECTED", "done", "vm-b"]]);
  });

  it("touches no CloudNet while the two do not reach each other, names them, and goes on from there", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    b.cutOff = true;
    const runs = [a.run, b.run];
    expect(await join(b)).toMatchObject({ state: "failed", step: "handshake", error: "CLUSTER_NO_HANDSHAKE", errorNodes: ["vm-b", "vm-a"] });
    expect([a.run, b.run]).toEqual(runs);
    expect(changes().some((o) => o.what === "config")).toBe(false);
    const before = [a.wireguard!.address, b.wireguard!.address, await rangeOf()];

    b.cutOff = false;
    expect(await join(b)).toMatchObject({ state: "done" });
    expect([a.wireguard!.address, b.wireguard!.address, await rangeOf()]).toEqual(before);
    expect((await log()).map(([, result]) => result)).toEqual(["requested", "failed", "requested", "done"]);
  });

  it("puts the first node back on its own when its CloudNet does not come back", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    a.broken = true;
    expect(await join(b)).toMatchObject({ state: "failed", step: "members", error: "CLUSTER_FIRST_NOT_BACK", errorNodes: ["vm-a"] });
    expect([a.run!.listener, b.run!.listener]).toEqual(["127.0.0.1", "127.0.0.1"]);
    expect(a.config).toBeNull();
    expect((await nodeDoc(a)).cluster?.state).toBe("joining");
  });

  it("leaves a network that works when its own CloudNet does not come back, and can be tried again", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    b.broken = true;
    expect(await join(b)).toMatchObject({ state: "failed", step: "node", error: "CLUSTER_NOT_BACK", errorNodes: ["vm-b"] });
    expect([a.run!.listener, b.run!.listener]).toEqual([a.wireguard!.address, "127.0.0.1"]);
    expect((await nodeDoc(b)).cluster?.state).toBe("joining");
    const run = a.run!.startedAt;

    b.broken = false;
    expect(await join(b)).toMatchObject({ state: "done" });
    // The first one was a cluster's node by then: not restarted once more.
    expect(a.run!.startedAt).toBe(run);
  });

  it("leaves static services where their files are: their tasks are tied to the first node", async () => {
    const task = (name: string, staticServices: boolean, associatedNodes: string[] = []) => ({ name, staticServices, associatedNodes });
    world.now.tasks = [task("Survival", true), task("Lobby", false), task("Tied", true, ["Node-9"]), task("Odd.Name", true)];
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(world.now.tasks.map((t) => t.associatedNodes)).toEqual([[a.ownName], [], ["Node-9"], []]);
    const entry = await mongoose.connection.db!.collection("projectlogs").find({ action: "NETWORK_NODE_CONNECTED" }).sort({ _id: -1 }).limit(1).next();
    expect(entry!.details).toMatchObject({ nodeName: "vm-b", tied: ["Survival"] });
    // Made since: where its files are is for a person to say, and the page names it.
    world.now.tasks.push(task("Creative", true));
    globalThis.aetheraClustersSeen?.clear();
    expect((await view.clusterView(f.id, { manage: false })).loose).toEqual(["Creative", "Odd.Name"]);
    expect(await join(await vm("vm-c"))).toMatchObject({ state: "done" });
    expect(world.now.tasks.at(-1)!.associatedNodes).toEqual([]);
  });

  it("is named after the panel's node where both CloudNets have one name", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    b.ownName = b.run!.id = a.ownName;
    expect(await join(b)).toMatchObject({ state: "done" });
    expect([a.run!.id, b.run!.id]).toEqual(["Node-1", "vm-b"]);
  });

  describe("with a node on the panel's own machine", () => {
    const PORTS = [44955, 45954];
    const mark = (one: Vm) =>
      NodeModel.updateOne(
        { _id: one.id },
        { $set: { local: { engine: "engine-one", hosts: ["local"], proxyPort: 44950, servicePorts: PORTS, memoryMaxMb: 4096, at: new Date() } } },
      );
    const shown = async (manage = true) => (await view.clusterView(f.id, { manage })).nodes;
    beforeEach(() => {
      docker.engine = "engine-one";
    });

    it("goes like any other, once an admin said where the others reach it", async () => {
      const a = await vm("vm-a");
      const b = await vm("vm-b");
      await mark(a);
      // It calls the panel from inside the machine: that address is no other's to use, and is not shown as one.
      await expect(connect.connectNode(f.id, b.id, actor)).rejects.toMatchObject({ code: "CLUSTER_NO_ENDPOINT", nodes: ["vm-a"] });
      expect((await shown())[0]).toMatchObject({ endpoint: null, local: { servicePorts: PORTS } });
      expect((await shown())[1]).toMatchObject({ canConnect: true, local: null });

      await view.setNodeEndpoint(f.id, a.id, actor, { host: "203.0.113.77" });
      expect(await join(b)).toMatchObject({ state: "done", error: null });
      expect(b.wireguard?.peers.map((peer) => peer.host)).toEqual(["203.0.113.77"]);
      expect((await nodeDoc(a)).cluster).toMatchObject({ state: "member" });
      // Its ports are the node admins' to see.
      expect((await shown(false)).map((one) => one.local)).toEqual([null, null]);
    });

    it("can be the one that joins", async () => {
      await vm("vm-a");
      const b = await vm("vm-b");
      await mark(b);
      await view.setNodeEndpoint(f.id, b.id, actor, { host: "203.0.113.77" });
      expect((await shown())[1]).toMatchObject({ canConnect: true });
      expect(await join(b)).toMatchObject({ state: "done", error: null });
    });

    it("is an ordinary one once the panel runs elsewhere", async () => {
      const a = await vm("vm-a");
      await mark(a);
      docker.engine = "engine-two";
      expect((await shown())[0]).toMatchObject({ local: null, endpoint: { host: "203.0.113.1", set: false } });
    });

    it("has its servers reached at its own ports alone", () => {
      const at = (taskName: string, node: string, port: number) => ({
        configuration: {
          serviceId: { taskName, taskServiceId: 1, nameSplitter: "-", nodeUniqueId: node, uniqueId: "aaaaaaaa-0000-4000-8000-000000000001", environmentName: "MINECRAFT_SERVER" },
        },
        lifeCycle: "RUNNING",
        processSnapshot: { pid: 4242 },
        connectedTime: 1_797_000_005_000,
        address: { host: node === "here" ? "10.64.1.1" : "10.64.1.2", port },
      });
      const services = { services: [at("Fits", "here", 45000), at("Above", "here", 46000), at("Far", "there", 46000)] };
      const nodesAt = new Map([["here", "10.64.1.1"], ["there", "10.64.1.2"]]);
      expect(cloudnet.reachOf(services, nodesAt, new Map([["here", [44955, 45954] as const]]))).toEqual([{ service: "Above-1", problem: "port" }]);
      expect(cloudnet.reachOf(services, nodesAt)).toEqual([]);
    });
  });

  it("is refused, with the reason and before anything is done, while it cannot work", async () => {
    const a = await vm("vm-a");
    const first = { statusCode: 409, code: "CLUSTER_IS_FIRST" };
    await expect(connect.connectNode(f.id, a.id, actor)).rejects.toMatchObject(first);
    const b = await vm("vm-b");
    await expect(connect.connectNode(f.id, a.id, actor)).rejects.toMatchObject(first);
    const refused = (code: string) => expect(connect.connectNode(f.id, b.id, actor), code).rejects.toMatchObject({ statusCode: 409, code });
    a.online = false;
    await refused("CLUSTER_NODE_OFFLINE");
    a.online = true;
    await NodeModel.updateOne({ _id: b.id }, { $set: { seenAddress: "::ffff:203.0.113.1" } });
    await refused("CLUSTER_SAME_ENDPOINT");
    await NodeModel.updateOne({ _id: b.id }, { $unset: { seenAddress: 1 } });
    await refused("CLUSTER_NO_ENDPOINT");
    expect(world.now.orders).toEqual([]);
    expect(await log()).toEqual([]);
  });

  it("takes one change at a time, and one of a panel that stopped for over", async () => {
    await vm("vm-a");
    const b = await vm("vm-b");
    b.cutOff = true;
    await connect.connectNode(f.id, b.id, actor);
    await expect(connect.connectNode(f.id, b.id, actor)).rejects.toMatchObject({ code: "CLUSTER_BUSY" });
    await expect(remove.removeFromNetwork(f.id, b.id, actor, { wait: false })).rejects.toMatchObject({ code: "CLUSTER_BUSY" });
    await jobs.jobDone(f.id);

    // Left running by a process that is gone.
    const left = (beat: Date) => NetworkModel.updateOne({ _id: f.id }, { $set: { "cluster.job.state": "running", "cluster.job.error": null, "cluster.job.beat": beat } });
    await left(new Date());
    await jobs.startClusters();
    expect(await jobOf()).toMatchObject({ state: "failed", error: "CLUSTER_INTERRUPTED" });
    await left(new Date(Date.now() - jobs.JOB_STALE_MS - 1));
    expect(jobs.settled(await jobOf())).toMatchObject({ state: "failed", error: "CLUSTER_INTERRUPTED" });
    b.cutOff = false;
    expect(await join(b)).toMatchObject({ state: "done" });
  });

  it("writes nothing once another change took its place", async () => {
    await vm("vm-a");
    const b = await vm("vm-b");
    b.cutOff = true;
    await connect.connectNode(f.id, b.id, actor);
    await NetworkModel.updateOne({ _id: f.id }, { $set: { "cluster.job.id": "another", "cluster.job.step": "theirs" } });
    await jobs.jobDone(f.id);
    expect(await jobOf()).toMatchObject({ id: "another", step: "theirs", state: "running" });
  });
});

describe("a network's private range", () => {
  const counter = (from: number) => () => from++;

  it("is none a machine uses, also one only its helper knows of", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    a.used = ["10.64.0.0/11", "172.17.0.0/16"];
    const refused: string[] = [];
    b.refuses = (range) => {
      if (refused.length < 3) refused.push(range);
      return refused.includes(range);
    };
    expect(await join(b)).toMatchObject({ state: "done" });
    const range = await rangeOf();
    expect(Number(range.split(".")[1])).toBeGreaterThanOrEqual(96);
    expect(refused).toHaveLength(3);
    expect(refused).not.toContain(range);
    // Both moved to it, and its addresses start anew.
    expect([a.wireguard!.address, b.wireguard!.address]).toEqual([range.replace(".0/24", ".1"), range.replace(".0/24", ".2")]);
  });

  it("is given up after some tries, with no CloudNet touched", async () => {
    await vm("vm-a");
    const b = await vm("vm-b");
    b.refuses = () => true;
    expect(await join(b)).toMatchObject({ state: "failed", step: "tunnel", error: "CLUSTER_RANGE_USED", errorNodes: ["vm-b"] });
    expect(world.now.orders.filter((o) => o.node === b.id && o.what === "wireguard")).toHaveLength(5);
    expect(changes().some((o) => o.what === "config")).toBe(false);
  });

  it("is in another private block where a provider routes all of 10.0.0.0/8, and where all of them are used, the node is named", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    b.used = ["10.0.0.0/8", "172.16.0.0/13"];
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(await rangeOf()).toMatch(/^172\.(2[4-9]|3[01])\.\d+\.0\/24$/);
    expect(a.run!.connected.has(b)).toBe(true);
    // No node is reached in there, but at any other address of such a net.
    const inIt = (await rangeOf())!.replace(".0/24", ".9");
    await expect(view.setNodeEndpoint(f.id, b.id, actor, { host: inIt })).rejects.toMatchObject({ code: "CLUSTER_BAD_ENDPOINT" });
    await view.setNodeEndpoint(f.id, b.id, actor, { host: "172.16.0.9" });
    await jobs.jobDone(f.id);

    const other = await networkFixture();
    await mayManage(other.users.admin, true);
    await vm("vm-c", other.id);
    const d = await vm("vm-d", other.id);
    d.used = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
    await connect.connectNode(other.id, d.id, other.users.admin);
    await jobs.jobDone(other.id);
    expect(await jobOf(other.id)).toMatchObject({ state: "failed", step: "check", error: "CLUSTER_NO_RANGE", errorNodes: ["vm-d"] });
  });

  it("does not hold an address one of the nodes is reached at", async () => {
    await vm("vm-a");
    const b = await vm("vm-b");
    // A net the two machines share, which this one says nothing of.
    await NodeModel.updateOne({ _id: b.id }, { $set: { wireguardEndpoint: { host: "192.168.7.5", port: 51820 } } });
    b.used = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/22", "192.168.4.0/23", "192.168.6.0/24", "192.168.8.0/21", "192.168.16.0/20", "192.168.32.0/19", "192.168.64.0/18", "192.168.128.0/17"];
    expect(await join(b)).toMatchObject({ state: "failed", error: "CLUSTER_NO_RANGE", errorNodes: ["vm-b"] });
  });

  it("stays the cluster's when a third machine uses it, and the two run on", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const c = await vm("vm-c");
    const range = await rangeOf();
    c.used = [range];
    expect(await join(c)).toMatchObject({ state: "failed", error: "CLUSTER_RANGE_USED", errorNodes: ["vm-c"] });
    expect(await rangeOf()).toBe(range);
    expect(a.run!.connected.has(b)).toBe(true);
  });

  it("waits for another time where a backup is made or restored: the node is named, its CloudNet runs on, and the next try takes it in", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    b.backup = true;
    const run = b.run;
    expect(await join(b)).toMatchObject({ state: "failed", step: "node", error: "CLUSTER_BACKUP_RUNS", errorNodes: ["vm-b"] });
    expect(b.run).toBe(run);
    b.backup = false;
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(a.run!.connected.has(b)).toBe(true);
  });

  it("is another network's never, and no address is given twice", async () => {
    const { claimAddress, claimRange, pickRange } = await import("@/lib/networks/cluster-range");
    const other = await networkFixture();
    const ranges = [await claimRange(f.id, [], new Set()), await claimRange(other.id, [], new Set())];
    expect(new Set(ranges).size).toBe(2);
    await expect(NetworkModel.updateOne({ _id: other.id }, { $set: { "cluster.range": ranges[0] } })).rejects.toThrow(/duplicate/);
    const given = [];
    for (let i = 0; i < 254; i++) given.push(await claimAddress(f.id, ranges[0]));
    expect(new Set(given).size).toBe(254);
    expect(given).not.toContain(ranges[0].replace(".0/24", ".255"));
    await expect(claimAddress(f.id, ranges[0])).rejects.toMatchObject({ code: "CLUSTER_NO_RANGE" });

    const using = (...all: string[][]) => all.map((used, i) => ({ name: `vm-${i + 1}`, used }));
    const pick = (nodes: string[][], refused: string[] = []) => pickRange(using(...nodes), new Set(refused), counter(0));
    expect(pick([["10.64.0.0/24"], ["10.64.1.9/32"]])).toBe("10.64.2.0/24");
    // Any free one is as likely as the others.
    expect(pickRange(using([]), new Set(), (max) => max - 1)).toBe("10.127.255.0/24");
    expect(pick([["10.0.0.0/8"], ["172.16.0.0/16"]], ["172.17.0.0/24"])).toBe("172.17.1.0/24");
    expect(pick([["10.0.0.0/8", "172.16.0.0/12"]])).toBe("192.168.0.0/24");
    // Named is who leaves none alone, or else each one without whom there would be one, or else all.
    const ten = "10.0.0.0/8";
    const rest = ["172.16.0.0/12", "192.168.0.0/16"];
    const named = (...nodes: string[][]) => {
      try {
        return pick(nodes);
      } catch (err) {
        return (err as { code: string; nodes: string[] }).nodes;
      }
    };
    expect(named([ten], [ten, ...rest], ["203.0.113.0/24"])).toEqual(["vm-2"]);
    expect(named([ten], rest, ["203.0.113.0/24"])).toEqual(["vm-1", "vm-2"]);
    expect(named([ten], [ten], rest, rest)).toEqual(["vm-1", "vm-2", "vm-3", "vm-4"]);
  });
});

describe("a third node", () => {
  it("joins while the others run on", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const runs = [a.run!.startedAt, b.run!.startedAt];
    const c = await vm("vm-c");
    expect(await join(c)).toMatchObject({ state: "done" });
    expect([a.run!.startedAt, b.run!.startedAt]).toEqual(runs);
    for (const one of [a, b, c]) {
      expect(one.run!.connected.size).toBe(2);
      expect(one.wireguard!.peers).toHaveLength(2);
      // Also for its next start.
      expect(one.config!.spec.nodes).toHaveLength(2);
    }
  });

  it("that was lost is connected again with a restart of its own CloudNet only", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    part(a, b);
    const run = a.run!.startedAt;
    const { address } = b.wireguard!;
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(a.run!.startedAt).toBe(run);
    expect(a.run!.connected.has(b)).toBe(true);
    expect(b.wireguard!.address).toBe(address);
  });

  it("is not whole while one of the others does not see it", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const c = await vm("vm-c");
    // Every tunnel stands, and b's CloudNet forgets the new one again.
    const set = b.run!.known.set.bind(b.run!.known);
    b.run!.known.set = (id, address) => (id === c.ownName ? (set(id, "10.0.0.1"), b.run!.known) : set(id, address));
    expect(await join(c)).toMatchObject({ state: "failed", step: "whole", error: "CLUSTER_NOT_WHOLE", errorNodes: expect.arrayContaining(["vm-b", "vm-c"]) });
    expect(a.run!.connected.has(b)).toBe(true);
  });
});

describe("what a node says of itself", () => {
  const keyOf = async (one: Vm) => ((await NodeModel.findById(one.id).lean()) as unknown as { cluster?: { publicKey: string } }).cluster?.publicKey;

  it("is no key of another node: the one that said it is named, not the one it belongs to", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const own = b.key;
    const c = await vm("vm-c");
    // A member, and then a new one.
    b.key = a.key;
    expect(await join(c)).toMatchObject({ state: "failed", step: "check", error: "CLUSTER_SAME_KEY", errorNodes: ["vm-b"] });
    expect(await keyOf(b)).toBe(own);
    b.key = own;
    c.key = a.key;
    expect(await join(c)).toMatchObject({ state: "failed", step: "check", error: "CLUSTER_SAME_KEY", errorNodes: ["vm-c"] });
    expect(await keyOf(c)).toBeUndefined();
    expect(a.run!.connected.has(b)).toBe(true);
    c.key = `${"C".repeat(42)}A=`;
    expect(await join(c)).toMatchObject({ state: "done" });
  });

  it("names both of two that say the same key for the first time, and takes a machine again whose old node was revoked", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    const own = b.key;
    b.key = a.key;
    expect(await join(b)).toMatchObject({ state: "failed", error: "CLUSTER_SAME_KEY", errorNodes: ["vm-a", "vm-b"] });
    b.key = own;
    expect(await join(b)).toMatchObject({ state: "done" });
    await nodes.revokeNode(b.id, actor);
    await shut.shutOutsDone();
    const again = await vm("vm-b2");
    again.key = own;
    expect(await join(again)).toMatchObject({ state: "done" });
    expect(a.run!.connected.has(again)).toBe(true);
  });

  it("of its address is in no other node's way: the one that only called from there is named, and an admin can set it for the right one", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const c = await vm("vm-c");
    const calledFrom = (one: Vm, address: string) => NodeModel.updateOne({ _id: one.id }, { $set: { seenAddress: address } });
    const named = async (one: Vm) => connect.connectNode(f.id, one.id, actor).then(
      () => [],
      (err: { code: string; nodes: string[] }) => [err.code, ...err.nodes],
    );
    // A new one, where a member is already.
    await calledFrom(c, "203.0.113.2");
    expect(await named(c)).toEqual(["CLUSTER_SAME_ENDPOINT", "vm-c"]);
    // A member, where another one is: who was there first is not known, until an admin says it.
    await calledFrom(c, "203.0.113.3");
    await calledFrom(b, "203.0.113.1");
    expect(await named(c)).toEqual(["CLUSTER_SAME_ENDPOINT", "vm-a", "vm-b"]);
    await view.setNodeEndpoint(f.id, a.id, actor, { host: "203.0.113.1", port: 51820 });
    await jobs.jobDone(f.id);
    expect(await named(c)).toEqual(["CLUSTER_SAME_ENDPOINT", "vm-b"]);
    // Two that are both set are a person's mistake.
    await expect(view.setNodeEndpoint(f.id, b.id, actor, { host: "203.0.113.1", port: 51820 })).rejects.toMatchObject({ code: "CLUSTER_SAME_ENDPOINT" });
    await calledFrom(b, "203.0.113.2");
    expect(await join(c)).toMatchObject({ state: "done" });
    // One on the panel's own machine calls from inside it.
    const local = await vm("vm-local");
    await NodeModel.updateOne(
      { _id: local.id },
      { $set: { local: { engine: "engine-one", hosts: ["local"], proxyPort: 44950, servicePorts: [44955, 45954], memoryMaxMb: 4096, at: new Date() } } },
    );
    await calledFrom(local, "172.18.0.1");
    expect((await tab()).nodes.at(-1)).toMatchObject({ name: "vm-local", endpoint: null });
    await expect(view.setNodeEndpoint(f.id, b.id, actor, { host: (await rangeOf()).replace(".0/24", ".9") })).rejects.toMatchObject({ code: "CLUSTER_BAD_ENDPOINT" });
  });
});

describe("who started a change", () => {
  const lose: [string, () => Promise<unknown>][] = [
    ["nodes.manage", () => mayManage(actor, false)],
    ["the network", () => NetworkModel.updateOne({ _id: f.id }, { $pull: { members: { userId: new mongoose.Types.ObjectId(actor) } } })],
    ["their account", () => UserModel.updateOne({ _id: actor }, { $set: { enabled: false } })],
  ];

  it.each(lose)("holds the right to start it: not without %s", async (_what, take) => {
    await vm("vm-a");
    const b = await vm("vm-b");
    await take();
    await expect(connect.connectNode(f.id, b.id, actor)).rejects.toMatchObject({ statusCode: expect.any(Number) });
    expect((await NetworkModel.findById(f.id).lean())!.cluster?.job ?? null).toBeNull();
    expect([changes(), await log()]).toEqual([[], []]);
  });

  it.each(lose)("holds it when a removal has waited and begins to stop things: not without %s", async (_what, take) => {
    const [a, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    const before = changes().length;
    await remove.removeFromNetwork(f.id, b.id, actor, { wait: true });
    await vi.waitFor(() => expect(b.run!.drain).toBe(true), { timeout: 5000, interval: 5 });
    await take();
    expect(await jobs.sayToJob(f.id, b.id, "now", f.users.owner)).toBe(true);
    await jobs.jobDone(f.id);
    expect(await jobOf()).toMatchObject({ state: "failed", step: "stop", error: "CLUSTER_RIGHT_LOST" });
    expect(changes()).toHaveLength(before);
    expect([b.unit, (await nodeDoc(b)).state, a.run!.connected.has(b)]).toEqual(["active", "active", true]);
    // Someone who holds it takes it to its end.
    actor = f.users.manager;
    await mayManage(actor, true);
    await remove.removeFromNetwork(f.id, b.id, actor, { wait: false });
    await jobs.jobDone(f.id);
    expect(await jobOf()).toMatchObject({ state: "done" });
    expect((await nodeDoc(b)).state).toBe("removed");
  });

  it("holds it before each step of a removal: the node stays on the others' lists, or in the panel's", async () => {
    for (const [order, step, left] of [["stop", "members", true], ["wireguard", "node", false]] as const) {
      const [a, b] = await cluster(`vm-a-${step}`, `vm-b-${step}`);
      const did = world.now[order];
      world.now[order] = (async (id: string, spec: never) => {
        const answer = await did(id, spec);
        await mayManage(actor, false);
        return answer;
      }) as never;
      await remove.removeFromNetwork(f.id, b.id, actor, { wait: false });
      await jobs.jobDone(f.id);
      expect(await jobOf(), step).toMatchObject({ state: "failed", step, error: "CLUSTER_RIGHT_LOST" });
      expect([a.wireguard!.peers.length === 1, (await nodeDoc(b)).state], step).toEqual([left, "active"]);
      world.now[order] = did as never;
      await mayManage(actor, true);
      for (const one of [b, a]) {
        await remove.removeFromNetwork(f.id, one.id, actor, { wait: false });
        await jobs.jobDone(f.id);
      }
      world.now = new FakeVms();
    }
  });

  it("holds it when a CloudNet is to restart, or the others are told: not after that", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const c = await vm("vm-c");
    const told = world.now.wireguard;
    world.now.wireguard = async (id, spec) => {
      await mayManage(actor, false);
      return told(id, spec);
    };
    const before = changes().length;
    expect(await join(c)).toMatchObject({ state: "failed", step: "handshake", error: "CLUSTER_RIGHT_LOST" });
    await mayManage(actor, true);
    await connect.applyCluster(f.id, actor);
    await jobs.jobDone(f.id);
    expect(await jobOf()).toMatchObject({ state: "failed", step: "members", error: "CLUSTER_RIGHT_LOST" });
    expect(changes().slice(before).filter((o) => o.what === "config")).toEqual([]);
    expect(a.run!.connected.has(b)).toBe(true);
  });
});

describe("a task whose node left", () => {
  const gone = async (one: Vm) => {
    await remove.removeFromNetwork(f.id, one.id, actor, { wait: false });
    await jobs.jobDone(f.id);
    globalThis.aetheraClustersSeen?.clear();
    return jobOf();
  };
  const shown = async () => {
    globalThis.aetheraClustersSeen?.clear();
    const { job, orphans } = await tab();
    return { job: job?.orphans ?? null, orphans };
  };
  const home = (task: string, to: Vm, ...from: Vm[]) => ({
    task,
    commands: [`tasks task ${task} add node ${to.ownName}`, ...from.map((one) => `tasks task ${task} remove node ${one.ownName}`)],
  });

  it("is named with the removal, and on the tab until it has another one", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    const task = (name: string, ...on: Vm[]) => ({ name, staticServices: true, associatedNodes: on.map((one) => one.ownName) });
    world.now.tasks = [task("Survival", b), task("Both", a, b), task("Anywhere"), task("Creative", c), task("x.name", b)];
    expect(await shown()).toEqual({ job: null, orphans: [] });
    expect(await gone(b)).toMatchObject({ state: "done", orphans: [{ task: "Survival", gone: [b.ownName] }, { task: "x.name", gone: [b.ownName] }] });
    const named = [home("Survival", a, b), { task: "x.name", commands: null }];
    expect(await shown()).toEqual({ job: named, orphans: [] });
    const entry = (await mongoose.connection.db!.collection("projectlogs").find({}).toArray()).at(-1)!;
    expect(entry.details).toMatchObject({ orphans: "Survival, x.name" });

    // Put away, the tab still has it: what is open does not go with the message.
    await jobs.dismissJob(f.id, (await jobOf()).id);
    expect(await shown()).toEqual({ job: null, orphans: named });
    // Also when one more leaves, and the last one is on its own again.
    expect(await gone(c)).toMatchObject({ orphans: [{ task: "Creative", gone: [c.ownName] }] });
    expect(await shown()).toEqual({ job: [home("Creative", a, c)], orphans: named });
    await remove.backToStandalone(f.id, actor);
    await jobs.jobDone(f.id);
    const all = [home("Creative", a, c), home("Survival", a, b), named[1]];
    expect(await shown()).toEqual({ job: null, orphans: all });
    // The commands are ones CloudNet takes, and then it is at home.
    for (const command of all.flatMap((one) => one.commands ?? [])) await client.cloudnetCommand(a.id, command);
    expect(await shown()).toEqual({ job: null, orphans: [named[1]] });
    expect(world.now.tasks.map((one) => one.associatedNodes)).toEqual([[a.ownName], [a.ownName, b.ownName], [], [a.ownName], [b.ownName]]);
  });

  it("is named of a revoked node too, and none of one that is only away", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    world.now.tasks = [{ name: "Survival", staticServices: true, associatedNodes: [b.ownName] }, { name: "Creative", staticServices: true, associatedNodes: [c.ownName] }];
    await nodes.revokeNode(b.id, actor);
    await shut.shutOutsDone();
    // Its machine is off, and the first one hears that.
    await world.now.stop(c.id);
    c.online = false;
    expect(a.run!.connected.size).toBe(0);
    expect((await shown()).orphans.map((one) => one.task)).toEqual(["Survival"]);
  });

  it("asks nothing of a network that never had a second node", async () => {
    await vm("vm-a");
    await tab();
    expect(world.now.rests).toEqual([]);
  });
});

describe("what came of a change", () => {
  it("is put away for everyone and for good, but not while it runs, and not what came after", async () => {
    await vm("vm-a");
    const b = await vm("vm-b");
    b.cutOff = true;
    const failed = await join(b);
    expect((await tab()).job).toMatchObject({ id: failed.id, state: "failed" });
    await jobs.dismissJob(f.id, "another");
    expect((await tab()).job).not.toBeNull();
    await jobs.dismissJob(f.id, failed.id);
    expect([(await tab()).job, (await view.clusterView(f.id, { manage: false })).job]).toEqual([null, null]);
    // The next one is shown again, and stays while it runs.
    await connect.connectNode(f.id, b.id, actor);
    await jobs.dismissJob(f.id, (await jobOf()).id);
    expect((await tab()).job).toMatchObject({ state: "running" });
    await jobs.jobDone(f.id);
    expect((await tab()).job).toMatchObject({ state: "failed" });
  });
});

describe("removing a node", () => {
  async function leave(one: Vm, wait: boolean, meanwhile: () => Promise<void> = async () => {}) {
    await remove.removeFromNetwork(f.id, one.id, actor, { wait });
    await meanwhile();
    await jobs.jobDone(f.id);
    return jobOf();
  }
  const draining = async () => {
    await vi.waitFor(async () => expect((await nodeDocByState("leaving")) !== null).toBe(true), { timeout: 5000, interval: 5 });
    // What the panel knows of the services is fresh now, and not read again for a moment.
    await states.getNetworkState(f.id);
  };
  const nodeDocByState = (state: NodeClusterState) => NodeModel.findOne({ network: new mongoose.Types.ObjectId(f.id), "cluster.state": state }).lean();

  it("waits for its services, and leaves the others a network that works", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    a.services = [{ task: "Proxy", environment: "VELOCITY" }];
    b.services = [{ task: "Lobby" }, { task: "Survival", isStatic: true }];
    const { NetworkBackupModel } = await import("@/lib/db/models/network-backup");
    const backup = { network: f.id, service: "Survival-2", node: b.id, createdBy: actor };
    const [, making] = await NetworkBackupModel.create([
      { ...backup, state: "ready" },
      { ...backup, state: "creating" },
      { ...backup, node: a.id, state: "ready" },
    ]);
    expect(await remove.removalOf(f.id, b.id)).toEqual({
      services: [
        { name: "Lobby-1", static: false, stopped: false },
        { name: "Survival-2", static: true, stopped: false },
      ],
      known: true,
      drains: true,
      online: true,
      backups: 1,
    });
    const run = a.run!.startedAt;
    const job = await leave(b, true, async () => {
      await draining();
      expect(b.run!.drain).toBe(true);
      const shown = await view.clusterView(f.id, { manage: true });
      expect(shown.job).toMatchObject({ kind: "remove", step: "drain", waiting: true });
      expect(shown.nodes[1].link).toBe("draining");
      expect((await nodeDoc(b)).state).toBe("active");
      // CloudNet ends itself once the last one is gone.
      world.now.emptied(b);
      states.forgetNetworkStates();
    });
    expect(job).toMatchObject({ state: "done", nodeName: "vm-b", errorNodes: [] });
    expect((await nodeDoc(b)).state).toBe("removed");
    // Nothing waits for a backup it was at: it will never say how that ended.
    expect(await NetworkBackupModel.findById(making._id)).toMatchObject({ state: "failed", error: "INTERRUPTED" });
    expect(b.unit).toBe("inactive");
    expect([b.wireguard, b.config]).toEqual([null, null]);
    // The first one: not restarted, without the peer, and without the entry now and at its next start.
    expect(a.run).toMatchObject({ startedAt: run, known: new Map() });
    expect(a.wireguard!.peers).toEqual([]);
    expect(a.config!.spec.nodes).toEqual([]);
    expect((await log()).slice(2)).toEqual([["NETWORK_NODE_REMOVED", "requested", "vm-b"], ["NETWORK_NODE_REMOVED", "done", "vm-b"]]);
    // The next one gets an address nobody had.
    const c = await vm("vm-c");
    expect(await join(c)).toMatchObject({ state: "done" });
    expect(c.wireguard!.address.endsWith(".3")).toBe(true);
  });

  it("does not wait for what is only still known of it, once its CloudNet has ended itself", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    const job = await leave(b, true, async () => {
      await draining();
      world.now.emptied(b);
      // The state is read again, over the one that had its service.
      globalThis.aetheraNetworkStates!.get(f.id)!.readAt = 0;
      expect((await states.getNetworkState(f.id)).services).toMatchObject([{ name: "Lobby-1", old: true }]);
    });
    expect(job).toMatchObject({ state: "done", errorNodes: [] });
  }, 10_000);

  it("lets it take no new services when its CloudNet ended itself and systemd started it again before anyone looked", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    const job = await leave(b, true, async () => {
      await draining();
      world.now.emptied(b);
      world.now.start(b);
      expect(b.run!.drain).toBe(false);
      b.services = [{ task: "Lobby" }];
      states.forgetNetworkStates();
      await vi.waitFor(() => expect(b.run!.drain).toBe(true), { timeout: 5000, interval: 5 });
      expect((await jobOf()).step).toBe("drain");
      world.now.emptied(b);
      states.forgetNetworkStates();
    });
    expect(job).toMatchObject({ state: "done", nodeName: "vm-b", errorNodes: [] });
    expect(b.unit).toBe("inactive");
  });

  it("stops waiting when a person says so", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    const job = await leave(b, true, async () => {
      await draining();
      expect(await jobs.sayToJob(f.id, b.id, "now", f.users.owner)).toBe(true);
    });
    expect(job.state).toBe("done");
    expect(world.now.orders.some((o) => o.node === b.id && o.what === "stop")).toBe(true);
    expect(await jobs.sayToJob(f.id, b.id, "now", f.users.owner)).toBe(false);
    // Who said it is in the log, beside who started the removal; what came too late is not.
    expect((await removals()).map((entry) => [entry.details.result, entry.actor.toString()])).toEqual([
      ["requested", actor],
      ["now", f.users.owner],
      [undefined, actor],
    ]);
  });

  it.each([false, true])("keeps it after all when a person says so (its CloudNet ended itself meanwhile: %s)", async (ended) => {
    const [a, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    const job = await leave(b, true, async () => {
      await draining();
      if (ended) world.now.emptied(b);
      await jobs.sayToJob(f.id, b.id, "cancel", f.users.owner);
    });
    expect(job).toMatchObject({ state: "done", step: "cancelled" });
    expect((await nodeDoc(b)).cluster?.state).toBe("member");
    expect(b.run).toMatchObject({ drain: false });
    expect(a.run!.connected.has(b)).toBe(true);
    expect((await log()).at(-1)).toEqual(["NETWORK_NODE_REMOVED", "cancelled", "vm-b"]);
    expect((await removals()).map((entry) => entry.actor.toString())).toEqual([actor, f.users.owner]);
  });

  it("can be taken back when it ended half way: the node is connected again", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    const shown = async () => (await view.clusterView(f.id, { manage: true })).nodes[1];
    await leave(b, true, async () => {
      await draining();
      expect(await shown()).toMatchObject({ link: "draining", canConnect: false });
      // The panel ended in the middle of it.
      await NetworkModel.updateOne({ _id: f.id }, { $set: { "cluster.job.id": "gone", "cluster.job.state": "failed" } });
    });
    expect((await nodeDoc(b)).cluster?.state).toBe("leaving");
    expect(await shown()).toMatchObject({ link: "draining", canConnect: true });
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(b.run).toMatchObject({ drain: false });
    expect((await nodeDoc(b)).cluster?.state).toBe("member");
  });

  it("works for one that is dead, and for one that was revoked", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    b.online = false;
    expect(await leave(b, true)).toMatchObject({ state: "done", errorNodes: [] });
    expect((await nodeDoc(b)).state).toBe("removed");
    expect(world.now.orders.some((o) => o.node === b.id && o.what === "stop")).toBe(false);
    for (const one of [a, c]) expect(one.wireguard!.peers).toHaveLength(1);

    c.online = false;
    await NodeModel.updateOne({ _id: c.id }, { $set: { state: "revoked" } });
    expect(await leave(c, true)).toMatchObject({ state: "done" });
    expect(a.wireguard!.peers).toEqual([]);
    expect(a.run!.known.size).toBe(0);
  });

  it("marks a member that was away, which gets what it missed with apply", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    c.online = false;
    expect(await leave(b, false)).toMatchObject({ state: "done", errorNodes: ["vm-c"] });
    expect((await nodeDoc(c)).cluster?.outdated).toBe(true);
    expect(c.wireguard!.peers).toHaveLength(2);
    expect((await view.clusterView(f.id, { manage: true })).job).toMatchObject({ kind: "remove", state: "done", errorNodes: ["vm-c"] });

    c.online = true;
    await connect.applyCluster(f.id, actor);
    await jobs.jobDone(f.id);
    expect(await jobOf()).toMatchObject({ kind: "apply", state: "done", errorNodes: [] });
    expect(c.wireguard!.peers.map((p) => p.publicKey)).toEqual([a.key]);
    expect(c.config!.spec.nodes).toHaveLength(1);
    // Its CloudNet, which ran on, knows the one that is gone no more either.
    expect(c.run!.known.size).toBe(1);
    expect((await nodeDoc(c)).cluster?.outdated).toBe(false);
  });

  it("leaves nothing to tell those that let go of it, and tells one that was away when it is back", async () => {
    await shut.followShutOuts();
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    c.online = false;
    expect(await leave(b, false)).toMatchObject({ state: "done", errorNodes: ["vm-c"] });
    expect((await tab()).stillIn).toEqual([{ node: "vm-c", online: false, revoked: "vm-b" }]);
    expect(changes().some((o) => o.node === a.id && o.what === "keep")).toBe(false);
    c.online = true;
    await connected(c);
    expect(keys(c)).toEqual([a.key]);
    expect((await tab()).stillIn).toEqual([]);
  });

  it("is the only way for a node in a cluster: the admin's removal is refused", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    const { removeNode } = await import("@/lib/nodes/node.service");
    await expect(removeNode(b.id, actor, { leaveData: true })).rejects.toMatchObject({ statusCode: 409, code: "NODE_IN_CLUSTER" });
    expect((await nodeDoc(b)).state).toBe("active");
  });

  it("does not wait where nothing says when the services are gone, nor for a network's only node", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    part(a, b);
    b.services = [{ task: "Lobby" }];
    expect(await leave(b, true)).toMatchObject({ state: "failed", step: "drain", error: "CLUSTER_NOT_WHOLE", errorNodes: ["vm-b"] });
    expect((await nodeDoc(b)).cluster?.state).toBe("member");
    expect(await leave(b, false)).toMatchObject({ state: "done" });
    expect((await remove.removalOf(f.id, a.id)).drains).toBe(false);
    expect(await leave(a, true)).toMatchObject({ state: "done" });
    expect((await nodeDoc(a)).state).toBe("removed");
  });

  it("takes the last node back to 127.0.0.1 without WireGuard, only when asked", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    await expect(remove.backToStandalone(f.id, actor)).rejects.toMatchObject({ code: "CLUSTER_NOT_ALONE" });
    await leave(b, false);
    expect(a.run!.listener).toBe(a.wireguard!.address);
    expect(await view.clusterView(f.id, { manage: true })).toMatchObject({ clustered: false, canStandalone: true });
    await remove.backToStandalone(f.id, actor);
    await jobs.jobDone(f.id);
    expect(await jobOf()).toMatchObject({ kind: "standalone", state: "done" });
    expect(a).toMatchObject({ wireguard: null, config: null });
    expect(a.run!.listener).toBe("127.0.0.1");
    expect((await nodeDoc(a)).cluster).toBeUndefined();
    await expect(remove.backToStandalone(f.id, actor)).rejects.toMatchObject({ code: "CLUSTER_NOT_IN_ONE" });
  });
});

/** The panel hears of a node that connected, as presence tells it. */
async function connected(one: Vm): Promise<void> {
  for (const { hook, roles } of world.hooks) if (roles.includes("cloudnet")) hook(one.id);
  await shut.shutOutsDone();
}
/** Revokes as an admin does, and waits for what that sets off, which the revoke itself does not. */
async function revoke(one: Vm): Promise<void> {
  await nodes.revokeNode(one.id, actor);
  await vi.waitFor(() => expect(globalThis.aetheraShutOuts?.size).toBeGreaterThan(0), { timeout: 5000, interval: 2 });
  await shut.shutOutsDone();
}
const owed = async (one: Vm) => ((await NodeModel.findById(one.id).lean())!.stillPeerOf ?? []).map(String);

describe("revoking a node of a cluster", () => {
  it("shuts it out on every other node at once, with nobody asked and no CloudNet restarted", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    const runs = [a.run!.startedAt, c.run!.startedAt];
    const before = changes().length;
    await revoke(b);
    expect([keys(a), keys(c)]).toEqual([[c.key], [a.key]]);
    for (const one of [a, c]) {
      expect(one.config!.spec.nodes).toHaveLength(1);
      // CloudNet's own list too, while it runs.
      expect([...one.run!.known.keys()]).not.toContain(b.run!.id);
      expect(one.run!.connected.has(b)).toBe(false);
    }
    expect([a.run!.startedAt, c.run!.startedAt]).toEqual(runs);
    expect(a.run!.connected.has(c)).toBe(true);
    expect(changes().slice(before).map((o) => o.what)).toEqual(["keep", "keep"]);
    expect(await owed(b)).toEqual([]);
    const shown = await tab();
    expect(shown).toMatchObject({ stillIn: [], split: null });
    expect(shown.nodes.map((n) => [n.link, n.revoked, n.outdated])).toEqual([["connected", false, false], ["apart", true, false], ["connected", false, false]]);
    expect((await log()).filter(([action]) => action === "NETWORK_NODE_SHUT_OUT").map((one) => one.slice(1)).sort()).toEqual([["done", "vm-a"], ["done", "vm-c"]]);
  });

  it("neither waits for the others nor fails because of them", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    const { wireguardOrder } = world.now;
    world.now.wireguardOrder = async (id, args) => held.then(() => wireguardOrder(id, args));
    await nodes.revokeNode(b.id, actor);
    expect((await nodeDoc(b)).state).toBe("revoked");
    expect(keys(a)).toEqual([b.key]);
    // Until it said so, the tab does not say it is done.
    expect((await tab()).stillIn).toEqual([{ node: "vm-a", online: true, revoked: "vm-b" }]);
    go();
    await vi.waitFor(async () => expect(await owed(b)).toEqual([]), { timeout: 5000, interval: 5 });
    expect(keys(a)).toEqual([]);
  });

  it("is made up for by one that was away once it is back, also with a panel that started since", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    c.online = false;
    await revoke(b);
    expect([keys(a), keys(c)]).toEqual([[c.key], [a.key, b.key].sort()]);
    expect(await owed(b)).toEqual([c.id]);
    expect((await tab()).stillIn).toEqual([{ node: "vm-c", online: false, revoked: "vm-b" }]);
    expect((await log()).filter(([action, result]) => action === "NETWORK_NODE_SHUT_OUT" && result === "failed")).toEqual([["NETWORK_NODE_SHUT_OUT", "failed", "vm-c"]]);

    // Nothing of it is in the panel's memory, and the node it is about is removed meanwhile.
    shut.forgetShutOuts();
    await nodes.removeNode(b.id, actor, { leaveData: true, leftCluster: true });
    expect((await tab()).stillIn).toEqual([{ node: "vm-c", online: false, revoked: "vm-b" }]);
    await shut.followShutOuts();
    expect(keys(c)).toHaveLength(2);
    c.online = true;
    await connected(c);
    expect(keys(c)).toEqual([a.key]);
    expect(c.run!.known.size).toBe(1);
    expect(await owed(b)).toEqual([]);
    expect((await tab()).stillIn).toEqual([]);
  });

  it("is made up for at the panel's start by one that is there", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    // The panel stopped right after the revoke.
    await NodeModel.updateOne({ _id: b.id }, { $set: { state: "revoked", revokedBy: actor, stillPeerOf: [a.id] } });
    await shut.followShutOuts();
    await shut.shutOutsDone();
    expect(keys(a)).toEqual([]);
    expect(await owed(b)).toEqual([]);
  });

  it("is tried again when a node does not do it, and says so once in the log", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const { wireguardOrder } = world.now;
    let tries = 0;
    world.now.wireguardOrder = async (id, args) => {
      tries += 1;
      if (tries < 4) throw new Error("ufw is locked");
      return wireguardOrder(id, args);
    };
    await revoke(b);
    expect(await owed(b)).toEqual([a.id]);
    await vi.waitFor(async () => expect(await owed(b)).toEqual([]), { timeout: 5000, interval: 5 });
    await shut.shutOutsDone();
    expect(tries).toBe(4);
    expect(keys(a)).toEqual([]);
    expect((await log()).filter(([action]) => action === "NETWORK_NODE_SHUT_OUT").map((one) => one[1])).toEqual(["failed", "done"]);
  });

  it("stands although CloudNet's own list could not be changed, which waits for apply", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const { rest } = world.now;
    world.now.rest = async () => Promise.reject(new Error("CloudNet restarts"));
    await revoke(b);
    expect(keys(a)).toEqual([]);
    expect(await owed(b)).toEqual([]);
    world.now.rest = rest;
    expect((await tab()).nodes[0].outdated).toBe(true);
    await connect.applyCluster(f.id, actor);
    await jobs.jobDone(f.id);
    expect(a.run!.known.size).toBe(0);
    expect((await nodeDoc(a)).cluster?.outdated).toBe(false);
  });

  it("is not undone by a change under way that had read the nodes before", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    part(a, c);
    part(b, c);
    const { status } = world.now;
    let done = false;
    world.now.status = async (id) => {
      if (!done) {
        done = true;
        await revoke(b);
      }
      return status(id);
    };
    // It names all three to each other: b is gone by the time it does.
    expect(await join(c)).toMatchObject({ state: "failed" });
    expect(done).toBe(true);
    expect([keys(a), keys(c)]).toEqual([[c.key], [a.key]]);
    for (const one of [a, c]) expect(one.config!.spec.nodes).toHaveLength(1);
    // And without it.
    expect(await join(c)).toMatchObject({ state: "done" });
    expect(a.run!.connected.has(c)).toBe(true);
  });

  it.each(["connect", "apply"] as const)("comes after an order of a %s that is on its way already", async (kind) => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    if (kind === "connect") part(a, c);
    const runs = [a.run!.startedAt, c.run!.startedAt];
    const { wireguardOrder } = world.now;
    let revoked: Promise<void> | null = null;
    const under = vi.fn();
    world.now.wireguardOrder = async (id, args) => {
      const named = JSON.stringify(args).includes(b.key);
      if (named && !revoked && id === a.id) {
        under();
        // Checked, and on its way: the revoke happens, and the node carries the order out after it.
        revoked = nodes.revokeNode(b.id, actor);
        await revoked;
        await vi.waitFor(() => expect(globalThis.aetheraShutOuts?.size).toBeGreaterThan(0), { timeout: 5000, interval: 2 });
      }
      return wireguardOrder(id, args);
    };
    if (kind === "connect") await connect.connectNode(f.id, c.id, actor);
    else await connect.applyCluster(f.id, actor);
    await jobs.jobDone(f.id);
    await shut.shutOutsDone();
    expect(under).toHaveBeenCalledOnce();
    // A connect was for a cluster with b: nobody reaches b, or the node refuses that, and no CloudNet restarts. Apply goes on without b.
    const { state, step, errorNodes } = await jobOf();
    if (kind === "connect") expect(["failed handshake", "failed node"]).toContain(`${state} ${step}`);
    else expect([state, errorNodes]).toEqual(["done", []]);
    expect([a.run!.startedAt, c.run!.startedAt]).toEqual(runs);
    expect([keys(a), keys(c)]).toEqual([[c.key], [a.key]]);
    for (const one of [a, c]) expect([...one.run!.known.keys()]).not.toContain(b.run!.id);
  });

  it("keeps a machine that is in the network again as a new node", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const { address } = b.wireguard!;
    a.online = false;
    await revoke(b);
    a.online = true;
    // The same machine, with its WireGuard key and CloudNet's name of before; the panel missed that a is back.
    const again = await vm("vm-b2");
    again.key = b.key;
    again.ownName = b.ownName;
    again.run!.id = b.run!.id;
    world.now.vms.delete(b.id);
    expect(await join(again)).toMatchObject({ state: "done" });
    await shut.shutOutAt(a.id);
    expect(a.wireguard!.peers).toMatchObject([{ publicKey: b.key, address: again.wireguard!.address }]);
    expect(again.wireguard!.address).not.toBe(address);
    expect(a.run!.connected.has(again)).toBe(true);
    expect(await owed(b)).toEqual([]);
  });

  it("concerns no other network, and no node that is alone", async () => {
    const [a] = await cluster("vm-a", "vm-b");
    const g = await networkFixture();
    const x = await vm("vm-x", g.id);
    const orders = world.now.orders.length;
    await nodes.revokeNode(x.id, actor);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.now.orders).toHaveLength(orders);
    expect((await NodeModel.findById(x.id).lean())!.stillPeerOf).toBeUndefined();
    expect(keys(a)).toHaveLength(1);
  });
});

describe("a cluster that came apart", () => {
  const places = async () => (await tab()).nodes.map((n) => [n.link, n.canConnect]);

  it("is seen while both still say READY, whatever their clocks say", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    [a.clock, b.clock] = [7_200_000, -86_400_000];
    expect(await places()).toEqual([["connected", false], ["connected", false]]);
    world.now.cut(a, [b]);
    const said = await cloudnet.clusterSeenBy(a.id);
    expect(said.map((one) => one.ready)).toEqual([true, true]);
    const shown = await tab();
    expect(shown.nodes.map((n) => n.link)).toEqual(["apart", "apart"]);
    // Connecting goes nowhere while the line is cut, and touches no CloudNet.
    const runs = [a.run, b.run];
    expect(await join(b)).toMatchObject({ state: "failed", error: "CLUSTER_NO_HANDSHAKE" });
    expect([a.run, b.run]).toEqual(runs);
  });

  it("stays so when the line is back, and connecting the one that started later makes it whole", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    world.now.cut(a, [b]);
    world.now.mend(a, b);
    const shown = await tab();
    expect(shown).toMatchObject({ split: { keep: ["vm-a"], restart: ["vm-b"] } });
    expect(shown.nodes.map((n) => [n.link, n.canConnect])).toEqual([["apart", false], ["apart", true]]);
    const [first, second] = [a.run!.startedAt, b.run!.startedAt];
    expect(await join(b)).toMatchObject({ state: "done", error: null });
    expect(a.run!.startedAt).toBe(first);
    expect(b.run!.startedAt).toBeGreaterThan(second);
    expect(a.run!.connected.has(b) && b.run!.connected.has(a)).toBe(true);
    expect(await tab()).toMatchObject({ split: null });
    expect(await places()).toEqual([["connected", false], ["connected", false]]);
  });

  it("is healed at the network's first node when that one started later", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    world.now.start(a);
    expect(await places()).toEqual([["connected", false], ["connected", false]]);
    part(a, b);
    expect(await tab()).toMatchObject({ split: { keep: ["vm-b"], restart: ["vm-a"] } });
    expect(await places()).toEqual([["apart", true], ["apart", false]]);
    const run = b.run!.startedAt;
    expect(await join(a)).toMatchObject({ state: "done" });
    expect(b.run!.startedAt).toBe(run);
    expect(a.run!.connected.has(b)).toBe(true);
  });

  it("is so too when both see each other and each takes itself for the head", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const { rest } = world.now;
    world.now.rest = async (id, input) => {
      const answer = await rest(id, input);
      if ((input as { path: string }).path !== "/api/v3/cluster") return answer;
      const body = JSON.parse(answer.body as string) as { nodes: { local: boolean; head: boolean }[] };
      for (const node of body.nodes) node.head = node.local;
      return { ...answer, body: JSON.stringify(body) };
    };
    expect(a.run!.connected.has(b)).toBe(true);
    expect(await tab()).toMatchObject({ split: { keep: ["vm-a"], restart: ["vm-b"] } });
  });

  it("goes on at the larger side", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    part(a, b);
    part(a, c);
    expect(await tab()).toMatchObject({ split: { keep: ["vm-b", "vm-c"], restart: ["vm-a"] } });
    expect(await places()).toEqual([["apart", true], ["connected", false], ["connected", false]]);
  });

  it("is not one with a node whose CloudNet or whose runner does not run", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    b.online = false;
    // Its runner does not speak, its CloudNet does.
    expect(await tab()).toMatchObject({ split: null });
    expect(await places()).toEqual([["connected", false], ["connected", false]]);
    b.online = true;
    await world.now.stop(b.id);
    expect(await tab()).toMatchObject({ split: null });
    expect(await places()).toEqual([["apart", false], ["apart", true]]);
    expect(a.run!.connected.size).toBe(0);
  });

  it("is still one for those that have each other, though each of them waits for the one that is cut off", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    [a.clock, b.clock, c.clock] = [7_200_000, -86_400_000, 5_000];
    world.now.cut(a, [b, c]);
    // None hears anything new of any other.
    for (const one of [a, b, c]) expect((await cloudnet.clusterLiveAt(one.id)).filter((n) => n.ready && !n.self)).toEqual([]);
    expect(await places()).toEqual([["apart", true], ["connected", false], ["connected", false]]);
    expect((await tab()).split).toEqual({ keep: ["vm-b", "vm-c"], restart: ["vm-a"] });
    // Also when the machine itself is gone, and nobody can ask it.
    a.online = false;
    expect((await tab()).nodes.map((n) => n.link)).toEqual([expect.not.stringMatching(/^connected$/), "connected", "connected"]);
  });

  it("is not called whole while a node only says it is", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const { start } = world.now;
    // The line goes the moment b is back.
    world.now.start = (one) => {
      start.call(world.now, one);
      if (one === b) world.now.cut(a, [b]);
    };
    expect(await join(b)).toMatchObject({ state: "failed", step: "whole", error: "CLUSTER_NOT_WHOLE" });
  });

  it("brings back tasks that were deleted meanwhile: they are named with their node", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    world.now.tasks = [{ name: "Lobby", staticServices: false, associatedNodes: [] }];
    expect((await tab()).leftover).toEqual([]);
    b.ownTasks = ["Old", "Older"];
    expect((await tab(false)).leftover).toEqual([{ node: "vm-b", tasks: ["Old", "Older"] }]);
    // While they are apart each has its own: that says nothing yet.
    part(a, b);
    expect((await tab()).leftover).toEqual([]);
  });
});

describe("the network's state", () => {
  /** A new read, some seconds after the one before. */
  const read = async () => {
    const feed = globalThis.aetheraNetworkStates?.get(f.id);
    if (feed) feed.readAt = 0;
    return states.getNetworkState(f.id);
  };
  /** The next look at the cluster: the last one is old enough to tell who is silent. */
  const look = async () => {
    const feed = globalThis.aetheraNetworkStates!.get(f.id)!;
    const looks = new Map([...feed.known.looks].map(([id, one]) => [id, { ...one, at: 0 }]));
    feed.known = { ...feed.known, clusterDue: 0, looks };
    return read();
  };
  const alive = (state: NetworkState) => state.nodes.map((n) => [n.name, n.cloudnetAlive]);
  const lines = (state: NetworkState) => {
    const name = (id: string) => state.nodes.find((n) => n.id === id)!.name.slice(-1);
    return Object.fromEntries(state.links.map((one) => [one.nodes.map(name).sort().join(""), one.state]));
  };
  const askedOf = (one: Vm) => world.now.rests.filter((r) => r.node === one.id).map((r) => r.path.replace("/api/v3/", ""));

  it("has every two nodes of the cluster, and none for one that is on its own", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    expect((await read()).links).toEqual([]);
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(lines(await read())).toEqual({ ab: "connected" });
    const c = await vm("vm-c");
    expect(lines(await read())).toEqual({ ab: "connected" });
    // On its way in: it got its place, and is not connected yet.
    c.cutOff = true;
    expect(await join(c)).toMatchObject({ state: "failed", error: "CLUSTER_NO_HANDSHAKE" });
    expect(lines(await read())).toEqual({ ab: "connected", ac: "joining", bc: "joining" });
    c.cutOff = false;
    expect(await join(c)).toMatchObject({ state: "done" });
    const whole = await read();
    expect(lines(whole)).toEqual({ ab: "connected", ac: "connected", bc: "connected" });
    // A whole cluster is told by the one that is asked: no order for each of the others.
    world.now.rests.length = 0;
    await look();
    expect([askedOf(a).includes("cluster"), askedOf(b), askedOf(c)]).toEqual([true, [], []]);
    await revoke(b);
    expect(lines(await read())).toEqual({ ac: "connected" });
    a.online = c.online = false;
    expect(lines(await read())).toEqual({ ac: "unknown" });
  });

  it("is told by the side the cluster goes on with, when the one that was asked is the one that is cut off", async () => {
    const [a, b, c] = await cluster("vm-a", "vm-b", "vm-c");
    b.services = [{ task: "Lobby" }];
    expect(alive(await read())).toEqual([["vm-a", true], ["vm-b", true], ["vm-c", true]]);
    expect(globalThis.aetheraNetworkStates!.get(f.id)!.known.answered).toBe(a.id);
    world.now.cut(a, [b, c]);
    await look();
    const state = await look();
    expect(alive(state)).toEqual([["vm-a", false], ["vm-b", true], ["vm-c", true]]);
    expect(lines(state)).toEqual({ ab: "apart", ac: "apart", bc: "connected" });
    expect(state.services.map((s) => [s.nodeId, s.old === true])).toEqual([[b.id, false]]);
    // From then on one of them is asked, and each of the others only for how far it got, as they all wait for that one.
    world.now.rests.length = 0;
    await look();
    expect([askedOf(a), askedOf(b).filter((path) => path === "cluster"), askedOf(c)]).toEqual([["cluster"], ["cluster"], ["cluster"]]);
    // Nobody can say it for a while, the one cut off is asked again, and then the two can.
    b.online = false;
    await look();
    expect(globalThis.aetheraNetworkStates!.get(f.id)!.known.answered).toBe(a.id);
    b.online = true;
    expect(alive(await look())).toEqual([["vm-a", false], ["vm-b", true], ["vm-c", true]]);

    // The line is back and the split stays: the Nodes tab says the same.
    world.now.mend(a, b);
    world.now.mend(a, c);
    expect(lines(await look())).toEqual({ ab: "apart", ac: "apart", bc: "connected" });
    expect((await tab()).split).toEqual({ keep: ["vm-b", "vm-c"], restart: ["vm-a"] });
    expect(await join(a)).toMatchObject({ state: "done" });
    expect(lines(await look())).toEqual({ ab: "connected", ac: "connected", bc: "connected" });
  });

  it("does not take a node for heard from that connected and then never said a word", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    await read();
    world.now.cut(a, [b], b);
    await look();
    const state = await look();
    expect(alive(state)).toEqual([["vm-a", true], ["vm-b", false]]);
    expect(lines(state)).toEqual({ ab: "apart" });
    expect((await cloudnet.clusterLiveAt(a.id)).map((one) => [one.cloudnetId, one.ready])).toEqual([[a.ownName, true], [b.ownName, false]]);
  });

  it("is told by the one of two that started first, whichever was asked", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    await read();
    world.now.start(a);
    part(a, b);
    const state = await look();
    expect(alive(state)).toEqual([["vm-a", false], ["vm-b", true]]);
    expect(lines(state)).toEqual({ ab: "apart" });
    expect((await tab()).split).toEqual({ keep: ["vm-b"], restart: ["vm-a"] });
  });

  it("still has a line between two whose CloudNets hear from each other while a runner is away, and none to one that is down", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    await read();
    b.online = false;
    expect(lines(await look())).toEqual({ ab: "connected" });
    b.online = true;
    await world.now.stop(b.id);
    expect(lines(await look())).toEqual({ ab: "apart" });
  });

  it("is the cluster's, not that of a node beside it that is still on its own", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    b.services = [{ task: "Lobby" }];
    // First by name, and it answers.
    const alone = await vm("aa-new");
    alone.services = [{ task: "Own" }];
    states.forgetNetworkStates();
    const state = await read();
    expect(state.services.map((s) => s.task)).toEqual(["Lobby"]);
    expect(lines(state)).toEqual({ ab: "connected" });
  });

  it("is the first node's while there is no cluster, also once that one is back", async () => {
    const a = await vm("vm-b");
    const b = await vm("vm-a");
    a.services = [{ task: "First" }];
    b.services = [{ task: "Second" }];
    a.online = false;
    await read();
    a.online = true;
    expect((await read()).services.map((s) => s.task)).toEqual(["First"]);
  });
});

describe("two networks", () => {
  it("never meet: no order for one names a key, address or name of the other's nodes", async () => {
    const g = await networkFixture();
    const both = [f.id, g.id];
    const own: Record<string, Vm[]> = { [f.id]: [], [g.id]: [] };
    const who = { [f.id]: actor, [g.id]: g.users.admin };
    await mayManage(who[g.id], true);
    // Alike in all a node says of itself.
    for (const name of ["1", "2", "3"]) {
      for (const id of both) {
        const one = await vm(`${id === f.id ? "f" : "g"}-${name}`, id);
        one.ownName = one.run!.id = `Node-${name}`;
        own[id].push(one);
      }
    }
    for (const i of [1, 2]) {
      await Promise.all(both.map((id) => connect.connectNode(id, own[id][i].id, who[id])));
      await Promise.all(both.map((id) => jobs.jobDone(id)));
      for (const id of both) expect(await jobOf(id)).toMatchObject({ state: "done" });
    }
    // A node of the other network is none here, whoever asks.
    const alien = own[g.id][1].id;
    const asked = world.now.orders.length;
    for (const tried of [
      () => connect.connectNode(f.id, alien, actor),
      () => remove.removeFromNetwork(f.id, alien, actor, { wait: false }),
      () => remove.removalOf(f.id, alien),
      () => view.setNodeEndpoint(f.id, alien, actor, { host: "198.51.100.9" }),
    ]) {
      await expect(tried()).rejects.toMatchObject({ statusCode: 404, code: "NODE_NOT_FOUND" });
    }
    expect(await jobs.sayToJob(f.id, alien, "now", actor)).toBe(false);
    expect(world.now.orders).toHaveLength(asked);

    await remove.removeFromNetwork(f.id, own[f.id][1].id, actor, { wait: false });
    await connect.applyCluster(g.id, who[g.id]);
    await Promise.all(both.map((id) => jobs.jobDone(id)));

    const ranges = { [f.id]: await rangeOf(f.id), [g.id]: await rangeOf(g.id) };
    expect(ranges[f.id]).not.toBe(ranges[g.id]);
    const clusterIds: Record<string, Set<string>> = { [f.id]: new Set(), [g.id]: new Set() };
    let checked = 0;
    for (const id of both) {
      const inRange = (address: string) => expect(address.startsWith(ranges[id].replace("0/24", ""))).toBe(true);
      const keys = own[id].map((one) => one.key);
      const hosts = new Set(own[id].map((one) => one.id));
      for (const { what, spec } of world.now.orders.filter((o) => hosts.has(o.node))) {
        if (what === "wireguard" && spec) {
          const { address, range, peers } = spec as WireguardSpec;
          expect(range).toBe(ranges[id]);
          for (const at of [address, ...peers.map((p) => p.address)]) inRange(at);
          for (const p of peers) expect(keys).toContain(p.publicKey);
          checked += 1;
        }
        if (what === "config" && spec) {
          for (const n of (spec as ClusterConfigSpec).nodes) inRange(n.address);
          clusterIds[id].add((spec as ClusterConfigSpec).clusterId);
        }
      }
      for (const one of own[id]) for (const other of one.run?.connected ?? []) expect(own[id]).toContain(other);
    }
    expect([clusterIds[f.id].size, clusterIds[g.id].size]).toEqual([1, 1]);
    expect([...clusterIds[f.id]]).not.toEqual([...clusterIds[g.id]]);
    expect(checked).toBeGreaterThan(10);
    expect((await nodeDoc(own[g.id][1])).state).toBe("active");
  });
});

describe("where a node is reached", () => {
  it("is what an admin says, and the cluster is told at once", async () => {
    const [a, b] = await cluster("vm-a", "vm-b");
    const run = a.run!.startedAt;
    expect(await view.setNodeEndpoint(f.id, b.id, actor, { host: " 2001:DB8::5 ", port: 443 })).toEqual({ told: true });
    await jobs.jobDone(f.id);
    expect(a.wireguard!.peers[0]).toMatchObject({ host: "2001:db8::5", port: 443 });
    expect(a.run!.startedAt).toBe(run);
    expect((await view.clusterView(f.id, { manage: true })).nodes[1].endpoint).toEqual({ host: "2001:db8::5", port: 443, set: true });
    expect(await view.setNodeEndpoint(f.id, b.id, actor, null)).toEqual({ told: true });
    await jobs.jobDone(f.id);
    expect(a.wireguard!.peers[0]).toMatchObject({ host: "203.0.113.2", port: 51820 });
    expect((await log()).filter(([action]) => action === "NETWORK_NODE_ENDPOINT")).toHaveLength(2);
  });

  it("is an address another machine can have, and no other node's", async () => {
    const a = await vm("vm-a");
    const b = await vm("vm-b");
    const bad = ["", "example.org", "127.0.0.1", "0.0.0.0", "10.64.0.1", "10.127.255.254", "224.0.0.1", "::1", "1.2.3.4/0", "1.2.3.4\nPostUp=x", null, 7, undefined];
    for (const host of bad) {
      await expect(view.setNodeEndpoint(f.id, b.id, actor, { host }), String(host)).rejects.toMatchObject({ statusCode: 400, code: "CLUSTER_BAD_ENDPOINT" });
    }
    for (const port of [0, 65536, 1.5, "51820"]) {
      await expect(view.setNodeEndpoint(f.id, b.id, actor, { host: "198.51.100.1", port }), String(port)).rejects.toMatchObject({ code: "CLUSTER_BAD_ENDPOINT" });
    }
    await view.setNodeEndpoint(f.id, a.id, actor, { host: "203.0.113.1" });
    await expect(view.setNodeEndpoint(f.id, b.id, actor, { host: "203.0.113.1" })).rejects.toMatchObject({ code: "CLUSTER_SAME_ENDPOINT" });
    // Behind one router, each with a port of its own.
    await view.setNodeEndpoint(f.id, b.id, actor, { host: "203.0.113.1", port: 51821 });
    expect(await join(b)).toMatchObject({ state: "done" });
    expect(a.wireguard!.peers[0]).toMatchObject({ host: "203.0.113.1", port: 51821 });
  });
});

describe("what the Nodes tab is told", () => {
  const links = async (manage: boolean) => (await view.clusterView(f.id, { manage })).nodes.map((n) => [n.link, n.canConnect]);

  it("is each node's place, with addresses only for who manages nodes", async () => {
    const a = await vm("vm-a");
    const alone = await view.clusterView(f.id, { manage: true });
    expect(alone).toMatchObject({ clustered: false, canStandalone: false, job: null, reach: [], loose: [] });
    expect(alone.nodes).toEqual([expect.objectContaining({ id: a.id, link: "alone", first: true, canConnect: false })]);

    const b = await vm("vm-b");
    expect(await links(true)).toEqual([["alone", false], ["alone", true]]);
    expect(await links(false)).toEqual([["alone", false], ["alone", false]]);
    await join(b);
    expect(await links(true)).toEqual([["connected", false], ["connected", false]]);

    part(a, b);
    const apart = await tab();
    expect(apart.nodes.map((n) => [n.link, n.canConnect])).toEqual([["apart", false], ["apart", true]]);

    globalThis.aetheraClustersSeen!.clear();
    a.online = b.online = false;
    const seen = await view.clusterView(f.id, { manage: false });
    expect(seen.nodes.map((n) => [n.link, n.address, n.endpoint])).toEqual([["unknown", null, null], ["unknown", null, null]]);
    expect(seen.uninstall).toBeNull();
    const all = JSON.stringify(apart) + JSON.stringify(seen);
    const { clusterId } = (await NetworkModel.findById(f.id).select("+clusterId").lean())!;
    for (const secret of [a.key, b.key, clusterId!]) expect(all).not.toContain(secret);
  });

  it("names services the other nodes cannot reach, and servers anybody might", async () => {
    const [, b] = await cluster("vm-a", "vm-b");
    globalThis.aetheraClustersSeen?.clear();
    const at = b.wireguard!.address;
    b.services = [
      { task: "Good" },
      { task: "Loop", address: { host: "127.0.0.1", port: 44955 } },
      { task: "Open", address: { host: "0.0.0.0", port: 44956 } },
      { task: "Low", address: { host: at, port: 30000 } },
      { task: "Wire", address: { host: at, port: 51820 } },
      { task: "Gone", stopped: true, address: { host: "127.0.0.1", port: 1 } },
      { task: "Proxy", environment: "VELOCITY", address: { host: "0.0.0.0", port: 25565 } },
    ];
    expect((await view.clusterView(f.id, { manage: false })).reach).toEqual([
      { service: "Loop-2", problem: "loopback" },
      { service: "Open-3", problem: "open" },
      { service: "Low-4", problem: "port" },
      { service: "Wire-5", problem: "port" },
    ]);
  });
});
