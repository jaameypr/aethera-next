import { EMPTY_NETWORK_STATE, type NetworkNodeState, type NetworkServiceState, type NetworkState, type NetworkTaskState } from "@/lib/networks/state-types";

/** States of a network for the tests of its services (#59): a proxy, a static and a rotating server. */

export const SURVIVAL_ID = "0b7c1c3e-5c0d-4f39-9a3e-2d8a4f0f1a01";
export const LOBBY_ID = "1c8d2d4f-6d1e-4a4a-8b4f-3e9b5a1a2b02";
export const PROXY_ID = "2d9e3e5a-7e2f-4b5b-9c5a-4fac6b2b3c03";

export function service(over: Partial<NetworkServiceState> & Pick<NetworkServiceState, "name" | "task">): NetworkServiceState {
  return {
    uniqueId: LOBBY_ID,
    kind: "server",
    static: false,
    nodeId: null,
    cloudnetNode: "Node-1",
    phase: "running",
    players: 3,
    maxPlayers: 20,
    motd: null,
    startedAt: 1_765_000_000_000,
    cpuPercent: 12,
    memory: { usedBytes: 100 * 1024 * 1024, maxBytes: 512 * 1024 * 1024 },
    port: 45955,
    ...over,
  };
}

/** Of another name it is one of another task, as CloudNet names a service by its task. */
export const survival = (nodeId: string | null, over: Partial<NetworkServiceState> = {}) =>
  service({ name: "Survival-1", task: (over.name ?? "Survival-1").replace(/-\d+$/, ""), uniqueId: SURVIVAL_ID, static: true, nodeId, ...over });
export const lobby = (nodeId: string | null, over: Partial<NetworkServiceState> = {}) =>
  service({ name: "Lobby-1", task: "Lobby", uniqueId: LOBBY_ID, nodeId, ...over });
export const proxy = (nodeId: string | null, over: Partial<NetworkServiceState> = {}) =>
  service({ name: "Proxy-1", task: "Proxy", uniqueId: PROXY_ID, kind: "proxy", nodeId, ...over });

export const task = (name: string, over: Partial<NetworkTaskState> = {}): NetworkTaskState => ({
  name,
  kind: "server",
  static: false,
  minServices: 1,
  maintenance: false,
  groups: [],
  ...over,
});

const node = (id: string, connected = true): NetworkNodeState => ({
  id,
  name: "cn1",
  cloudnetNode: "Node-1",
  connected,
  disconnectedSince: null,
  cloudnetAlive: true,
  local: false,
  draining: false,
  cloudnetVersion: "4.0.0-RC17",
  host: null,
});

/** A state read just now, of the three services on the one node. */
export function stateWith(nodeId: string | null, over: Partial<NetworkState> = {}): NetworkState {
  return {
    ...EMPTY_NETWORK_STATE,
    readAt: 1_765_000_000_000,
    stale: false,
    bridge: true,
    nodes: nodeId === null ? [] : [node(nodeId)],
    tasks: [task("Lobby"), task("Proxy", { kind: "proxy" }), task("Survival", { static: true, minServices: 0 })],
    services: [lobby(nodeId), proxy(nodeId), survival(nodeId)],
    ...over,
  };
}
