import type {
  NetworkLink,
  NetworkNodeState,
  NetworkPlayerState,
  NetworkServiceState,
  NetworkState,
  NetworkTaskState,
} from "@/lib/networks/state-types";

// A network's live state for the diagrams' tests: two nodes, one proxy, a
// lobby, a static survival and a minigame.

export const NODE_1 = "65f0000000000000000000a1";
export const NODE_2 = "65f0000000000000000000a2";

export function node(id: string, name: string, over: Partial<NetworkNodeState> = {}): NetworkNodeState {
  return {
    id,
    name,
    cloudnetNode: name,
    connected: true,
    disconnectedSince: null,
    cloudnetAlive: true,
    local: false,
    draining: false,
    cloudnetVersion: "4.0.0-RC17",
    host: {
      cores: 4,
      load: [1.5, 1, 0.5],
      memory: { totalBytes: 16 * 2 ** 30, availableBytes: 10 * 2 ** 30 },
      disk: { totalBytes: 100 * 2 ** 30, freeBytes: 60 * 2 ** 30 },
    },
    ...over,
  };
}

export function task(name: string, over: Partial<NetworkTaskState> = {}): NetworkTaskState {
  return { name, kind: "server", static: false, minServices: 1, maintenance: false, groups: [name], ...over };
}

export function service(name: string, over: Partial<NetworkServiceState> = {}): NetworkServiceState {
  return {
    name,
    task: name.replace(/-\d+$/, ""),
    uniqueId: `id-${name}`,
    kind: "server",
    static: false,
    nodeId: NODE_1,
    cloudnetNode: "vm-1",
    phase: "running",
    players: 0,
    maxPlayers: 50,
    motd: null,
    startedAt: Date.UTC(2026, 11, 15, 12, 0),
    cpuPercent: 3.2,
    memory: { usedBytes: 400 * 2 ** 20, maxBytes: 2 ** 30 },
    port: 25565,
    ...over,
  };
}

export function players(count: number, proxy: string, server: string | null): NetworkPlayerState[] {
  return Array.from({ length: count }, (_, i) => ({
    uniqueId: `${proxy}-${server}-${i}`,
    name: `Player_${proxy}_${server}_${i}`,
    proxy,
    server,
    onlineSince: null,
  }));
}

/** One node's CloudNet is down, and the others of its cluster list its services no more. */
export function oneSilent(): NetworkState {
  const state = network({ nodes: [node(NODE_1, "vm-1"), node(NODE_2, "vm-2", { cloudnetAlive: false })] });
  return { ...state, services: state.services.map((s) => (s.nodeId === NODE_2 ? { ...s, old: true as const } : s)) };
}

/** CloudNet let go of one static service when it stopped; nobody knows any more where the other one was. */
export const letGo = () =>
  network({
    remembered: [
      { name: "Survival-2", task: "Survival", nodeId: NODE_1 },
      { name: "Creative-1", task: "Creative", nodeId: null },
    ],
  });

/** Every two of these nodes, connected to each other or as `state` says of them. */
export function links(nodes: readonly { id: string }[], state: (a: string, b: string) => NetworkLink["state"] = () => "connected"): NetworkLink[] {
  return nodes.flatMap((a, i) => nodes.slice(i + 1).map((b): NetworkLink => ({ nodes: [a.id, b.id], state: state(a.id, b.id) })));
}

export function network(over: Partial<NetworkState> = {}): NetworkState {
  return {
    links: links(over.nodes ?? [{ id: NODE_1 }, { id: NODE_2 }]),
    readAt: Date.UTC(2026, 11, 15, 12, 30),
    stale: false,
    problem: null,
    bridge: true,
    nodes: [node(NODE_1, "vm-1"), node(NODE_2, "vm-2")],
    tasks: [
      task("Proxy", { kind: "proxy" }),
      task("Lobby"),
      task("Survival", { static: true }),
      task("BedWars", { minServices: 2 }),
    ],
    services: [
      service("Proxy-1", { kind: "proxy", players: 21 }),
      service("Lobby-1", { players: 12 }),
      service("Survival-1", { static: true, players: 9 }),
      service("BedWars-1", { nodeId: NODE_2, cloudnetNode: "vm-2", phase: "inRound" }),
      service("BedWars-2", { nodeId: NODE_2, cloudnetNode: "vm-2", phase: "starting", players: null }),
    ],
    remembered: [],
    players: [...players(12, "Proxy-1", "Lobby-1"), ...players(9, "Proxy-1", "Survival-1")],
    playersCut: false,
    ...over,
  };
}

/** Two hundred services in twenty game modes on four nodes, behind six proxies. */
export function largeNetwork(): NetworkState {
  const nodes = Array.from({ length: 4 }, (_, i) => node(`65f0000000000000000000b${i}`, `vm-${i + 1}`));
  const modes = Array.from({ length: 20 }, (_, i) => `Mode${i + 1}`);
  const on = (i: number) => ({ nodeId: nodes[i % 4].id, cloudnetNode: nodes[i % 4].name });
  const proxies = Array.from({ length: 6 }, (_, i) => service(`Proxy-${i + 1}`, { kind: "proxy", players: 100, ...on(i) }));
  const servers = modes.flatMap((mode, m) =>
    Array.from({ length: m === 0 ? 70 : 7 }, (_, i) => service(`${mode}-${i + 1}`, { players: 1, ...on(m + i) })),
  ).slice(0, 194);
  return network({
    nodes,
    tasks: [task("Proxy", { kind: "proxy", minServices: 6 }), ...modes.map((mode) => task(mode))],
    services: [...proxies, ...servers],
    players: servers.flatMap((s, i) => players(1, `Proxy-${(i % 6) + 1}`, s.name)),
  });
}

/** As much as a state holds at most: 64 nodes with a proxy each, 500 tasks, 1000 services, 500 players. */
export function fullNetwork(): NetworkState {
  const nodes = Array.from({ length: 64 }, (_, i) => node((0x65f0 + i).toString(16).padEnd(24, "0"), `vm-${i + 1}`));
  const on = (i: number) => ({ nodeId: nodes[i % 64].id, cloudnetNode: nodes[i % 64].name });
  const proxies = nodes.map((_, i) => service(`Proxy-${i + 1}`, { kind: "proxy", players: 8, ...on(i) }));
  const modes = Array.from({ length: 499 }, (_, i) => `Mode${i + 1}`);
  const servers = Array.from({ length: 936 }, (_, i) => {
    const mode = modes[i % 499];
    return service(`${mode}-${Math.floor(i / 499) + 1}`, { players: 1, ...on(i * 7) });
  });
  return network({
    nodes,
    tasks: [task("Proxy", { kind: "proxy", minServices: 64 }), ...modes.map((mode) => task(mode))],
    services: [...proxies, ...servers],
    players: Array.from({ length: 500 }, (_, i) => players(1, proxies[(i * 5) % 64].name, servers[i].name)[0]),
  });
}
