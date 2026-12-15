/**
 * Everything the panel is connected to (#58), for who manages its nodes:
 * the networks with their CloudNet nodes, the server nodes and the panel's
 * own machine. Put together from the node list (which is asked again now and
 * then) and the networks' overview. Pure: no texts, no places.
 */

/** What the overview needs of a row of the node list. */
export interface OverviewNodeRow {
  id: string;
  name: string;
  state: "pending" | "active" | "revoked" | "removed";
  online: boolean;
  connected?: boolean;
  lastSeenAt: string | null;
  serverCount?: number;
  role?: "servers" | "cloudnet";
  network?: { id: string; name: string; key: string } | null;
}

/** A network as the panel's state of all networks has it. */
export interface OverviewNetworkRow {
  id: string;
  key: string;
  name: string;
  /** Online now; null when nobody knows. */
  players: number | null;
  /** `players` is the last that was known. */
  old: boolean;
  nodes: {
    id: string;
    /** false: its CloudNet is down or cut off, whatever its runner says; null when nobody knows. */
    cloudnetAlive: boolean | null;
    /** On the panel's own machine (force mode). */
    local: boolean;
    /** Services CloudNet runs on it; null when nobody knows. */
    services: number | null;
    /** `services` is the last that was known. */
    old: boolean;
  }[];
}

/**
 * waiting: its install has not been run. unserved: it calls, but the panel has
 * no work for its runner's version. silent: its runner is connected, and its
 * CloudNet does not answer.
 */
export type Connection = "connected" | "unserved" | "silent" | "away" | "waiting";

export interface OverviewMachine {
  id: string;
  name: string;
  connection: Connection;
  /** When an away one was last heard of (milliseconds since 1970). */
  since: number | null;
  /** Services on a CloudNet node, servers on a server node; null when nobody knows, or it has not been installed yet. */
  servers: number | null;
  /** `servers` is the last that was known. */
  old: boolean;
  cloudnet: boolean;
  /** A CloudNet node on the panel's own machine. */
  forced: boolean;
}

export interface OverviewNetwork {
  id: string;
  name: string;
  players: number | null;
  /** `players` is the last that was known. */
  old: boolean;
  machines: OverviewMachine[];
}

export interface Overview {
  local: { servers: number | null; switchedOff: boolean };
  networks: OverviewNetwork[];
  serverNodes: OverviewMachine[];
}

const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;

function connectionOf(node: OverviewNodeRow): Connection {
  if (node.state === "pending") return "waiting";
  if (node.online) return "connected";
  return node.connected ? "unserved" : "away";
}

/** A revoked node is no part of it: the panel has no connection to it any more. */
export function overviewOf(
  local: { serverCount?: number; switchedOff?: boolean },
  nodes: readonly OverviewNodeRow[],
  rows: readonly OverviewNetworkRow[],
): Overview {
  const networks = new Map<string, OverviewNetwork>(
    rows.map((row) => [row.id, { id: row.id, name: row.name, players: row.players, old: row.old, machines: [] }]),
  );
  const said = new Map(rows.flatMap((row) => row.nodes.map((n) => [n.id, n] as const)));
  const serverNodes: OverviewMachine[] = [];
  for (const node of [...nodes].sort((a, b) => byName(a.name, b.name))) {
    if (node.state !== "active" && node.state !== "pending") continue;
    const seen = node.lastSeenAt === null ? NaN : Date.parse(node.lastSeenAt);
    const cloudnet = node.role === "cloudnet";
    const row = cloudnet ? said.get(node.id) : undefined;
    const connected = connectionOf(node);
    const connection = connected === "connected" && row?.cloudnetAlive === false ? "silent" : connected;
    const machine: OverviewMachine = {
      id: node.id,
      name: node.name,
      connection,
      since: connection === "away" && !Number.isNaN(seen) ? seen : null,
      servers: node.state === "pending" ? null : cloudnet ? (row?.services ?? null) : (node.serverCount ?? null),
      // The list of nodes is newer than the networks' states: one that went away since then is old as well.
      old: cloudnet && (row?.old === true || connection !== "connected"),
      cloudnet,
      forced: row?.local === true,
    };
    if (!cloudnet) {
      serverNodes.push(machine);
      continue;
    }
    // A network that is gone, or was made after the page was loaded.
    const id = node.network?.id ?? "";
    let network = networks.get(id);
    if (!network) {
      network = { id, name: node.network?.name ?? "", players: null, old: false, machines: [] };
      networks.set(id, network);
    }
    network.machines.push(machine);
  }
  return {
    local: { servers: local.serverCount ?? null, switchedOff: local.switchedOff === true },
    networks: [...networks.values()].sort((a, b) => byName(a.name, b.name)),
    serverNodes,
  };
}
