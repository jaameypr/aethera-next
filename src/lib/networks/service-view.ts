import "server-only";

import { byName } from "./cloudnet-parse";
import type { NetworkAccess } from "./network-access";
import { listNodesOfNetwork } from "./network-nodes";
import { getNetworkState } from "./network-state";
import { stateFor } from "./network-state-view";
import { nextNumber, numberOf } from "./service-names";
import { listServiceRecords, serviceRecord, unlistedOf, type NetworkServiceRecord } from "./service-memory";
import { stoppingOf } from "./service-stops";
import { isAway, isOld } from "./state-facts";
import type { ServiceAnswer, ServiceView, ServicesAnswer, StateFacts } from "./service-types";
import type { NetworkServiceState, NetworkState, NetworkTaskState } from "./state-types";

/**
 * The services of one network as its members see them (#59): the live state
 * (network-state.ts) as this member may see it (stateFor), and the static
 * services the panel remembers that CloudNet does not list now. It only
 * reads: what is remembered is noted as the state is read (service-memory.ts).
 *
 * A CloudNet may name a thousand of everything, so each list is gone through
 * once per answer, never once per service.
 */

/** The network, and what its member may do there. */
type Viewer = Pick<NetworkAccess, "id" | "permissions">;

type NodeNames = Map<string, { id: string; name: string; connected: boolean }>;

/** The panel's nodes by id: those of the state, and by name at least those it does not have. */
async function nodesOf(networkId: string, state: NetworkState, records: readonly NetworkServiceRecord[]): Promise<NodeNames> {
  const nodes: NodeNames = new Map(state.nodes.map((n) => [n.id, { id: n.id, name: n.name, connected: n.connected }]));
  if (records.some((r) => r.nodeId !== null && !nodes.has(r.nodeId))) {
    for (const n of await listNodesOfNetwork(networkId)) {
      if (!nodes.has(n.id)) nodes.set(n.id, { id: n.id, name: n.name, connected: n.online });
    }
  }
  return nodes;
}

/** A state, looked up by name: what the services of one answer are put together from. */
interface Look {
  networkId: string;
  state: NetworkState;
  nodes: NodeNames;
  tasks: ReadonlyMap<string, NetworkTaskState>;
  /** The names of each task's services, by the task. */
  taken: ReadonlyMap<string, string[]>;
}

function lookAt(networkId: string, state: NetworkState, nodes: NodeNames): Look {
  const taken = new Map<string, string[]>();
  for (const { task, name } of state.services) {
    const names = taken.get(task);
    if (names) names.push(name);
    else taken.set(task, [name]);
  }
  return { networkId, state, nodes, tasks: new Map(state.tasks.map((task) => [task.name, task])), taken };
}

function listed(s: NetworkServiceState, { networkId, state, nodes, tasks }: Look): ServiceView {
  return {
    name: s.name,
    task: s.task,
    kind: s.kind,
    static: s.static,
    listed: true,
    old: isOld(s, state),
    uniqueId: s.uniqueId,
    phase: s.phase,
    node: (s.nodeId !== null && nodes.get(s.nodeId)) || null,
    players: s.players,
    maxPlayers: s.maxPlayers,
    motd: s.motd,
    startedAt: s.startedAt,
    cpuPercent: s.cpuPercent,
    memory: s.memory,
    port: s.port,
    minServices: tasks.get(s.task)?.minServices ?? null,
    stopping: s.phase === "stopped" ? null : (stoppingOf(networkId, s, state.readAt) ?? (s.phase === "stopping" ? { restart: false, forced: false } : null)),
    autoDelete: s.autoDelete ?? null,
    next: null,
  };
}

/** The number CloudNet gives the next service of each task, as far as the state tells; worked out once per task. */
function nextNumbers({ taken }: Look): (task: string) => number | null {
  const known = new Map<string, number | null>();
  return (task) => {
    let next = known.get(task);
    if (next === undefined) known.set(task, (next = nextNumber(task, taken.get(task) ?? [])));
    return next;
  };
}

/** A static service by its record alone: CloudNet let go of it when it stopped, or was not read yet. */
function remembered(r: NetworkServiceRecord, { state, nodes, tasks }: Look, nextOf: (task: string) => number | null): ServiceView {
  const task = tasks.get(r.task);
  const own = numberOf(r.task, r.name);
  const next = state.readAt === null || own === null ? null : nextOf(r.task);
  return {
    name: r.name,
    task: r.task,
    kind: task?.kind ?? null,
    static: true,
    listed: false,
    old: state.stale || state.nodes.some((node) => node.id === r.nodeId && isAway(node)),
    uniqueId: null,
    phase: state.readAt === null ? null : "stopped",
    node: (r.nodeId !== null && nodes.get(r.nodeId)) || null,
    players: null,
    maxPlayers: null,
    motd: null,
    startedAt: null,
    cpuPercent: null,
    memory: null,
    port: null,
    minServices: task?.minServices ?? null,
    stopping: null,
    autoDelete: null,
    next: next === null || own === null ? null : `${r.task}${own.splitter}${next}`,
  };
}

const facts = ({ readAt, stale, problem, bridge }: NetworkState): StateFacts => ({ readAt, stale, problem, bridge });

/**
 * Every service of the network, by name. A static one that CloudNet does not
 * list is in it as long as its game mode is there and still static: one whose
 * game mode was deleted is gone, though its record (and its backups) stay.
 */
export async function listNetworkServices(access: Viewer): Promise<ServicesAnswer> {
  const state = stateFor(access, await getNetworkState(access.id));
  const records = unlistedOf(await listServiceRecords(access.id), state);
  const look = lookAt(access.id, state, await nodesOf(access.id, state, records));
  const nextOf = nextNumbers(look);
  const services = [...state.services.map((s) => listed(s, look)), ...records.map((r) => remembered(r, look, nextOf))];
  return { ...facts(state), services: services.sort((a, b) => byName(a.name, b.name)) };
}

/** One service of the network; none when it has ended, or never was. `name` is a checked one (isServiceName). */
export async function networkServiceView(access: Viewer, name: string): Promise<ServiceAnswer> {
  const state = stateFor(access, await getNetworkState(access.id));
  const now = state.services.find((s) => s.name === name);
  if (now) return { ...facts(state), service: listed(now, lookAt(access.id, state, await nodesOf(access.id, state, []))) };
  const record = await serviceRecord(access.id, name);
  if (!record) return { ...facts(state), service: null };
  const look = lookAt(access.id, state, await nodesOf(access.id, state, [record]));
  return { ...facts(state), service: remembered(record, look, nextNumbers(look)) };
}
