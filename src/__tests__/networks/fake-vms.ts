import { createHash } from "node:crypto";
import { HostError } from "@/host/errors";
import { parseRestCall, type RestAnswer } from "@/host/protocol/cloudnet";
import {
  parseClusterConfigSpec,
  parseClusterStatus,
  parseWireguardOrder,
  parseWireguardSpec,
  rangeTaken,
  type ClusterConfigSpec,
  type ClusterStatus,
  type CloudnetUnitState,
  type PeerName,
  type WireguardSpec,
} from "@/host/protocol/cluster";
import { json } from "./fake-cluster";

/**
 * Machines with a runner, a root helper, WireGuard and a CloudNet each,
 * behind the panel's side of the orders (#63). They do what the real ones
 * do where a cluster depends on it: a CloudNet listens where its config said
 * when it was started, connects to the others only then, and only to those
 * that know it, are its WireGuard peers both ways and have its cluster id;
 * the helper takes no entry for a node that is no peer, and no range its
 * machine uses. A CloudNet that lost another without a word goes on calling
 * it READY, with the last snapshot it got.
 */

interface Run {
  startedAt: number;
  id: string;
  listener: string;
  clusterId: string;
  known: Map<string, string>;
  connected: Set<Vm>;
  drain: boolean;
}

export interface Vm {
  id: string;
  key: string;
  online: boolean;
  ownName: string;
  used: string[];
  /** Ranges only the helper knows to be used: refused, though the status does not name them. */
  refuses: (range: string) => boolean;
  /** A backup is made or restored there: no join of a cluster meanwhile. */
  backup: boolean;
  wireguard: WireguardSpec | null;
  config: { spec: ClusterConfigSpec; address: string } | null;
  unit: CloudnetUnitState;
  run: Run | null;
  services: { task: string; isStatic?: boolean; stopped?: boolean; address?: { host: string; port: number }; environment?: string }[];
  /** Its CloudNet does not come up with a cluster's config. */
  broken: boolean;
  /** Its WireGuard packets get nowhere (a wrong endpoint). */
  cutOff: boolean;
  /** How far its clock is off. */
  clock: number;
  /** Tasks only this one has. */
  ownTasks: string[];
}

export interface Order {
  node: string;
  what: "status" | "wireguard" | "keep" | "config" | "stop" | "rest";
  spec?: unknown;
}

let starts = 0;
/** Moves with every look at a cluster, as a snapshot does every second. */
let seconds = 0;

export class FakeVms {
  readonly vms = new Map<string, Vm>();
  readonly orders: Order[] = [];
  /** The cluster's tasks, which its nodes share. */
  tasks: { name: string; staticServices: boolean; associatedNodes: string[] }[] = [];
  readonly rests: { node: string; method: string; path: string; body?: unknown }[] = [];
  /** The lines that are cut between two, with the second it happened. */
  private readonly cuts: { ends: [Vm, Vm]; at: number; unheard?: Vm }[] = [];

  add(id: string, ownName: string): Vm {
    const vm: Vm = {
      id,
      ownName,
      key: createHash("sha256").update(id).digest("base64"),
      online: true,
      used: [],
      refuses: () => false,
      backup: false,
      wireguard: null,
      config: null,
      unit: "active",
      run: null,
      services: [],
      broken: false,
      cutOff: false,
      clock: 0,
      ownTasks: [],
    };
    this.vms.set(id, vm);
    this.start(vm);
    return vm;
  }

  isOnline = (id: string): boolean => this.vms.get(id)?.online ?? false;

  /**
   * Nothing goes through between `a` and the others any more, and none was told. `unheard` had only connected, and said
   * nothing of itself yet. That was some seconds ago: by now each waits for the one it lost, and says nothing to anyone.
   */
  cut(a: Vm, others: Vm[], unheard?: Vm): void {
    for (const b of others) this.cuts.push({ ends: [a, b], at: seconds, unheard });
    seconds += 20;
  }

  /** When the node last wrote something of itself: now, unless it waits for one that it was cut off from. */
  private wroteAt(vm: Vm): number {
    return Math.min(seconds, ...this.cuts.filter(({ ends }) => ends.includes(vm)).map(({ at }) => at + 8));
  }

  /** The last of it that another one has: what it writes while it waits goes to nobody. */
  private heardAt(by: Vm, of: Vm): number {
    const wrote = this.wroteAt(of);
    return by === of ? wrote : (this.cutAt(by, of) ?? (wrote < seconds ? wrote - 1 : wrote));
  }

  /** The line is back. CloudNet has noticed the cut by then: the two do not see each other, and stay that way. */
  mend(a: Vm, b: Vm): void {
    this.cuts.splice(0);
    a.run?.connected.delete(b);
    b.run?.connected.delete(a);
  }

  private cutAt(a: Vm, b: Vm): number | null {
    return this.cuts.find(({ ends }) => ends.includes(a) && ends.includes(b))?.at ?? null;
  }

  /** The peers of one machine that have it as a peer too, where the packets get through. */
  tunnels(vm: Vm): Vm[] {
    const has = (a: Vm, b: Vm) => a.wireguard?.peers.some((p) => p.publicKey === b.key && p.address === b.wireguard?.address);
    return [...this.vms.values()].filter((o) => o !== vm && !o.cutOff && !vm.cutOff && this.cutAt(vm, o) === null && has(vm, o) && has(o, vm));
  }

  start(vm: Vm): void {
    this.end(vm);
    starts += 1;
    if (vm.broken && vm.config) {
      vm.unit = "failed";
      return;
    }
    vm.unit = "active";
    const { spec, address } = vm.config ?? { spec: null, address: "127.0.0.1" };
    // An address the machine does not have silently becomes 127.0.0.1.
    const listener = vm.wireguard?.address === address ? address : "127.0.0.1";
    const run: Run = {
      startedAt: 1_800_000_000_000 + starts * 1000,
      id: spec?.self ?? vm.ownName,
      listener,
      clusterId: spec?.clusterId ?? `own-${vm.id}`,
      known: new Map(spec?.nodes.map((n) => [n.id, n.address]) ?? []),
      connected: new Set(),
      drain: false,
    };
    vm.run = run;
    for (const other of this.tunnels(vm)) {
      const there = other.run;
      if (!there || there.clusterId !== run.clusterId) continue;
      const knows = (a: Run, b: Run, at: string | undefined) => a.known.get(b.id) === at && b.listener === at;
      if (!knows(run, there, other.wireguard?.address) || there.known.get(run.id) !== vm.wireguard?.address) continue;
      run.connected.add(other);
      there.connected.add(vm);
    }
  }

  private end(vm: Vm): void {
    for (const other of this.vms.values()) other.run?.connected.delete(vm);
    vm.run = null;
    vm.unit = "inactive";
  }

  /** A draining CloudNet without a service left ends itself. */
  emptied(vm: Vm): void {
    vm.services = [];
    if (vm.run?.drain) this.end(vm);
  }

  private reach(id: string): Vm {
    const vm = this.vms.get(id);
    if (!vm?.online) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
    return vm;
  }

  // --- what cloudnet.service.ts offers ---

  status = async (id: string): Promise<ClusterStatus> => {
    this.orders.push({ node: id, what: "status" });
    const vm = this.reach(id);
    const alive = new Set(this.tunnels(vm).map((o) => o.key));
    return parseClusterStatus({
      publicKey: vm.key,
      cloudnet: vm.unit,
      wireguard: vm.wireguard && {
        address: vm.wireguard.address,
        range: vm.wireguard.range,
        up: true,
        peers: vm.wireguard.peers.map((p) => ({ ...p, handshakeSeconds: alive.has(p.publicKey) ? 5 : null })),
      },
      config: vm.config ? { mode: "cluster", self: vm.config.spec.self, nodes: vm.config.spec.nodes } : { mode: "local" },
      used: vm.used,
    });
  };

  wireguard = async (id: string, spec: WireguardSpec | null): Promise<ClusterStatus> => {
    this.orders.push({ node: id, what: "wireguard", spec });
    const vm = this.reach(id);
    const wish = spec && parseWireguardSpec(spec);
    if (vm.config && vm.config.address !== wish?.address) {
      if (wish || vm.unit === "active") throw new HostError("REFUSED", "CloudNet listens at this node's address in the cluster");
      vm.config = null;
    }
    if (wish && wish.range !== vm.wireguard?.range && (rangeTaken(wish.range, vm.used) || vm.refuses(wish.range))) {
      throw new HostError("RANGE_TAKEN", `${wish.range} holds addresses this machine uses already`);
    }
    vm.wireguard = wish;
    this.lose(vm);
    return this.status(id);
  };

  /** No peer but these any more, as the order that shuts a revoked one out has it. */
  keep = async (id: string, peers: PeerName[]): Promise<ClusterStatus> => {
    this.orders.push({ node: id, what: "keep", spec: peers });
    const vm = this.reach(id);
    if (vm.wireguard) {
      const stays = vm.wireguard.peers.filter((p) => peers.some((one) => one.publicKey === p.publicKey && one.address === p.address));
      vm.wireguard = { ...vm.wireguard, peers: stays };
      if (vm.config) vm.config.spec = { ...vm.config.spec, nodes: vm.config.spec.nodes.filter((n) => stays.some((p) => p.address === n.address)) };
      this.lose(vm);
    }
    return this.status(id);
  };

  /** The order `cloudnet.wireguard`, as the panel gives it. */
  wireguardOrder = async (id: string, args: unknown): Promise<ClusterStatus> => {
    const order = parseWireguardOrder(JSON.parse(JSON.stringify(args)));
    return order && "keep" in order ? this.keep(id, order.keep) : this.wireguard(id, order);
  };

  private lose(vm: Vm): void {
    for (const one of this.vms.values()) {
      if (one === vm || !vm.run?.connected.has(one) || this.tunnels(vm).includes(one)) continue;
      vm.run.connected.delete(one);
      one.run?.connected.delete(vm);
    }
  }

  config = async (id: string, spec: ClusterConfigSpec | null): Promise<void> => {
    this.orders.push({ node: id, what: "config", spec });
    const vm = this.reach(id);
    if (spec) {
      const wish = parseClusterConfigSpec(spec);
      const peers = new Set(vm.wireguard?.peers.map((p) => p.address));
      if (!vm.wireguard) throw new HostError("REFUSED", "This node has no WireGuard address yet");
      if (wish.nodes.some((n) => !peers.has(n.address))) throw new HostError("REFUSED", "A node of the cluster is no WireGuard peer of this one");
      if (wish.restart && vm.backup) throw new HostError("BACKUP_BUSY", "A backup is being made or restored on this node");
      vm.config = { spec: wish, address: vm.wireguard.address };
      if (wish.restart) this.start(vm);
    } else if (vm.config) {
      vm.config = null;
      this.start(vm);
    }
  };

  stop = async (id: string): Promise<void> => {
    this.orders.push({ node: id, what: "stop" });
    this.end(this.reach(id));
  };

  rest = async (id: string, input: unknown): Promise<RestAnswer> => {
    const call = parseRestCall(JSON.parse(JSON.stringify(input)));
    this.rests.push({ node: id, method: call.method, path: call.path, body: call.body });
    const vm = this.reach(id);
    const run = vm.run;
    if (!run) throw new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API cannot be reached");
    const cluster = [vm, ...run.connected].filter((o): o is Vm & { run: Run } => o.run !== null);
    if (call.path === "/api/v3/node") {
      return json({ nodeInfoSnapshot: { startupMillis: run.startedAt, node: { uniqueId: run.id, listeners: [{ host: run.listener, port: 1410 }] } } });
    }
    if (call.path === "/api/v3/cluster") {
      const away = [...run.known].filter(([known]) => !cluster.some((o) => o.run.id === known));
      const said = (uniqueId: string, host: string) => ({ uniqueId, listeners: [{ host, port: 1410 }], properties: {} });
      seconds += 1;
      const snapshot = (o: Vm & { run: Run }) => ({
        creationTime: 1_800_000_000_000 + o.clock + this.heardAt(vm, o) * 1000,
        startupMillis: o.run.startedAt + o.clock,
        drain: o.run.drain,
      });
      const head = cluster.reduce((first, o) => (o.run.startedAt < first.run.startedAt ? o : first));
      return json({
        nodes: [
          ...cluster.map((o) => ({ node: said(o.run.id, o.run.listener), state: "READY", head: o === head, local: o === vm, nodeInfoSnapshot: o !== vm && this.cuts.some((c) => c.unheard === o && c.ends.includes(vm)) ? null : snapshot(o) })),
          ...away.map(([known, host]) => ({ node: said(known, host), state: "UNAVAILABLE", head: false, local: false, nodeInfoSnapshot: null })),
        ],
      });
    }
    if (call.path === "/api/v3/service") {
      return json({ services: cluster.flatMap((o) => o.services.map((s, i) => service(o.run, s, i + 1))) });
    }
    if (call.path === "/api/v3/task") {
      return json({ tasks: [...this.tasks, ...vm.ownTasks.map((name) => ({ name, staticServices: false, associatedNodes: [] }))] });
    }
    const [, named, rest] = /^\/api\/v3\/cluster\/([^/]+)\/(drain|command)$/.exec(call.path) ?? [];
    const target = cluster.find((o) => o.run.id === named);
    if (!target) return json({ title: "Not Found" }, 404);
    if (rest === "drain") {
      target.run.drain = call.query.draining === "true";
      if (target.run.drain && target.services.length === 0) this.end(target);
      return json({}, 202);
    }
    const { command } = call.body as { command: string };
    const add = /^cluster add (\S+) (\S+):1410$/.exec(command);
    const remove = /^cluster remove (\S+)$/.exec(command);
    const tie = /^tasks task (\S+) add node (\S+)$/.exec(command);
    // It finds a node it knows only, itself among them.
    if (tie && tie[2] === target.run.id) this.tasks.filter((t) => t.name === tie[1]).forEach((t) => t.associatedNodes.push(tie[2]));
    const untie = /^tasks task (\S+) remove node (\S+)$/.exec(command);
    if (untie) this.tasks.filter((t) => t.name === untie[1]).forEach((t) => (t.associatedNodes = t.associatedNodes.filter((id) => id !== untie[2])));
    if (add) target.run.known.set(add[1], add[2]);
    if (remove) {
      target.run.known.delete(remove[1]);
      for (const o of [...target.run.connected]) {
        if (o.run?.id !== remove[1]) continue;
        target.run.connected.delete(o);
        o.run.connected.delete(target);
      }
    }
    return json({ lines: [] });
  };
}

function service(run: Run, s: Vm["services"][number], n: number): Record<string, unknown> {
  const proxy = s.environment === "VELOCITY";
  const serviceId = {
    taskName: s.task,
    nameSplitter: "-",
    uniqueId: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`,
    taskServiceId: n,
    nodeUniqueId: run.id,
    environmentName: s.environment ?? "MINECRAFT_SERVER",
    environment: { name: s.environment ?? "MINECRAFT_SERVER", properties: proxy ? { isJavaProxy: true } : { isJavaServer: true } },
  };
  return {
    address: s.address ?? { host: run.listener, port: 44955 },
    processSnapshot: { pid: s.stopped ? -1 : 4242 },
    configuration: { serviceId, processConfig: {}, port: 44955, staticService: s.isStatic ?? false, autoDeleteOnStop: !s.isStatic, groups: [] },
    connectedTime: s.stopped ? -1 : 1_797_000_005_000,
    lifeCycle: s.stopped ? "STOPPED" : "RUNNING",
    properties: s.stopped ? {} : { Online: true, State: "LOBBY" },
  };
}
