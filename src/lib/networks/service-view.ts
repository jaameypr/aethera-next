import "server-only";

import { listNodesOfNetwork } from "./network-nodes";
import type { NetworkAccess } from "./network-access";
import { getNetworkState } from "./network-state";
import { stateFor } from "./network-state-view";
import { nextNumber, numberOf } from "./service-names";
import { listServiceRecords, rememberStaticServices, type NetworkServiceRecord } from "./service-records";
import { stoppingOf } from "./service-stops";
import type { ServiceAnswer, ServiceView, ServicesAnswer, StateFacts } from "./service-types";
import type { NetworkServiceState, NetworkState } from "./state-types";

/**
 * The services of one network as its members see them (#59): the live state
 * (network-state.ts) as this member may see it (stateFor), and the static services the panel remembers that
 * CloudNet does not list now. Reading them is what makes a static service
 * known: its record is made here.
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

function listed(networkId: string, s: NetworkServiceState, state: NetworkState, nodes: NodeNames): ServiceView {
  return {
    name: s.name,
    task: s.task,
    kind: s.kind,
    static: s.static,
    listed: true,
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
    minServices: state.tasks.find((task) => task.name === s.task)?.minServices ?? null,
    stopping: s.phase === "stopped" ? null : stoppingOf(networkId, s, state.readAt),
    autoDelete: s.autoDelete ?? null,
    next: null,
  };
}

/** The name CloudNet gives the next service of this one's task, as far as the state tells. */
function nextOf(r: NetworkServiceRecord, state: NetworkState): string | null {
  const number = nextNumber(r.task, state.services.filter((s) => s.task === r.task).map((s) => s.name));
  const own = numberOf(r.task, r.name);
  return number === null || own === null ? null : `${r.task}${own.splitter}${number}`;
}

/** A static service by its record alone: CloudNet let go of it when it stopped, or was not read yet. */
function remembered(r: NetworkServiceRecord, state: NetworkState, nodes: NodeNames): ServiceView {
  const task = state.tasks.find((one) => one.name === r.task);
  return {
    name: r.name,
    task: r.task,
    kind: task?.kind ?? null,
    static: true,
    listed: false,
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
    next: state.readAt === null ? null : nextOf(r, state),
  };
}

const facts = ({ readAt, stale, problem, bridge }: NetworkState): StateFacts => ({ readAt, stale, problem, bridge });

/**
 * Every service of the network, by name. A static one that CloudNet does not
 * list is in it as long as its game mode is there and still static: one whose
 * game mode was deleted is gone, though its record (and its backups) stay.
 */
export async function listNetworkServices(access: Viewer): Promise<ServicesAnswer> {
  const networkId = access.id;
  const state = stateFor(access, await getNetworkState(networkId));
  const records = await rememberStaticServices(networkId, state.services);
  const nodes = await nodesOf(networkId, state, records);
  const names = new Set(state.services.map((s) => s.name));
  const modes = new Set(state.tasks.filter((task) => task.static).map((task) => task.name));
  const services = [
    ...state.services.map((s) => listed(networkId, s, state, nodes)),
    ...records
      .filter((r) => !names.has(r.name) && (state.readAt === null || modes.has(r.task)))
      .map((r) => remembered(r, state, nodes)),
  ].sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  return { ...facts(state), services };
}

/** One service of the network; none when it has ended, or never was. `name` is a checked one (isServiceName). */
export async function networkServiceView(access: Viewer, name: string): Promise<ServiceAnswer> {
  const networkId = access.id;
  const state = stateFor(access, await getNetworkState(networkId));
  const now = state.services.find((s) => s.name === name);
  if (now) {
    const records = await rememberStaticServices(networkId, [now]);
    return { ...facts(state), service: listed(networkId, now, state, await nodesOf(networkId, state, records)) };
  }
  const record = (await listServiceRecords(networkId)).find((r) => r.name === name);
  if (!record) return { ...facts(state), service: null };
  return { ...facts(state), service: remembered(record, state, await nodesOf(networkId, state, [record])) };
}
