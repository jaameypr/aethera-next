/**
 * The live state of a CloudNet network (#58), as the panel's pages get it:
 * what network-state.ts reads from CloudNet, checked and made plain. One
 * shape for the diagrams, the list of services, the players and the cluster.
 *
 * Every text in it comes from a node (CloudNet, a plugin, a player) and is
 * shown as text only, never as markup. `null` says "not known", never "none".
 *
 * This file imports nothing, so client components may import it.
 */

/**
 * starting: prepared, or running but not yet online. running: online, players
 * may join. inRound: its State, Motd or Extra, as it last reported them,
 * names a round that runs. stopping: its process is still there and has left
 * CloudNet, so it saves and ends, whoever told it to. stopped: CloudNet keeps
 * it without a process (one it does not keep is gone from the list). Without
 * CloudNet's Bridge module there is no online and no round: a service that is
 * connected is `running`, and one that ends looks like one that starts.
 */
export type ServicePhase = "starting" | "running" | "inRound" | "stopping" | "stopped";

/** A proxy takes the players in; a server is where they play. */
export type ServiceKind = "proxy" | "server";

export interface NetworkServiceState {
  /** CloudNet's name of it, e.g. "Lobby-1": unique in the network, and its name in the panel's addresses. */
  name: string;
  /** Its task: the game mode. */
  task: string;
  uniqueId: string;
  kind: ServiceKind;
  /** Keeps its files when it stops; else it is made new from its templates each time. */
  static: boolean;
  /** The panel's id of the node it runs on; null when no node of the panel has CloudNet's name for it. */
  nodeId: string | null;
  /** CloudNet's uniqueId of that node. */
  cloudnetNode: string;
  phase: ServicePhase;
  /**
   * Players, Motd, CPU and memory are what the service last reported, not
   * live: it reports when someone joins or leaves, or a plugin has it do so,
   * and else at no set time. null without the Bridge module.
   */
  players: number | null;
  maxPlayers: number | null;
  motd: string | null;
  /** When it connected to its node (milliseconds since 1970). */
  startedAt: number | null;
  cpuPercent: number | null;
  memory: { usedBytes: number; maxBytes: number } | null;
  port: number | null;
  /**
   * CloudNet deletes it when it stops (its autoDeleteOnStop), and cannot
   * restart it then: the files of a static one stay. null or missing: not known.
   */
  autoDelete?: boolean | null;
  /**
   * CloudNet lists it no more since its node is away (its runner, or
   * CloudNet there): all of this is the last that was known of it. It goes
   * when the node is back or removed, or when it is listed on another one.
   */
  old?: true;
}

/**
 * Two nodes of the network's cluster (#63). connected: their CloudNets hear
 * from each other. apart: they do not, though they should. joining: one of
 * them is on its way in, and runs on its own until then. unknown: no node
 * could be asked. A node that is in no cluster has none of these.
 */
export interface NetworkLink {
  /** The panel's ids of the two. */
  nodes: [string, string];
  state: "connected" | "apart" | "joining" | "unknown";
}

/** A static service that CloudNet let go of when it stopped: the panel remembers it, as its files are still on its node. */
export interface RememberedService {
  name: string;
  task: string;
  /** The panel's id of the node it was last seen on; null when that is not known. */
  nodeId: string | null;
}

export interface NetworkTaskState {
  name: string;
  kind: ServiceKind;
  static: boolean;
  /** How many of it CloudNet keeps running, at least. */
  minServices: number;
  maintenance: boolean;
  groups: string[];
}

export interface NetworkPlayerState {
  uniqueId: string;
  name: string;
  /** The names of the proxy they came in through and of the server they are on. */
  proxy: string | null;
  server: string | null;
  onlineSince: number | null;
}

export interface NetworkNodeState {
  /** The panel's id and name of the node. */
  id: string;
  name: string;
  /** CloudNet's uniqueId of it, once it said it. */
  cloudnetNode: string | null;
  connected: boolean;
  /** Since when it is not connected (milliseconds since 1970). */
  disconnectedSince: number | null;
  /**
   * Whether its CloudNet runs and the others of its cluster hear from it: a
   * runner can be connected beside a CloudNet that is down or cut off. null:
   * nobody could say.
   */
  cloudnetAlive: boolean | null;
  /** On the panel's own machine (force mode, #64). */
  local: boolean;
  /** CloudNet starts nothing new on it. */
  draining: boolean;
  cloudnetVersion: string | null;
  host: {
    cores: number;
    load: [number, number, number];
    memory: { totalBytes: number; availableBytes: number };
    disk: { totalBytes: number; freeBytes: number };
  } | null;
}

export interface NetworkState {
  /** When the services were last read (milliseconds since 1970); null: not yet, nothing is known. */
  readAt: number | null;
  /** No node of the network answers now: what follows is the last that was known. */
  stale: boolean;
  /**
   * Why it (or a part of it, which then stays as it was) could not be read,
   * as a code for error-text.ts; null when it was. TIMEOUT: CloudNet takes
   * long to answer, which is not the same as away.
   */
  problem: string | null;
  /** Whether CloudNet's Bridge module answers: without it no players and no rounds. null: not known yet. */
  bridge: boolean | null;
  nodes: NetworkNodeState[];
  /** Every two nodes of the cluster; empty while the network has none. */
  links: NetworkLink[];
  tasks: NetworkTaskState[];
  services: NetworkServiceState[];
  /** The static services that are not among `services`: stopped, and started again from here. While nothing was read (`readAt` null), nobody knows what they do. */
  remembered: RememberedService[];
  /** null without the Bridge module. */
  players: NetworkPlayerState[] | null;
  /** There are more players than `players` names: it has an end. */
  playersCut: boolean;
}

/**
 * A network in the overview of everything the panel is connected to, for who
 * manages its nodes: its nodes and their runners' connections, and of what
 * is in it only how much (who manages the nodes need not be a member). The
 * numbers are the last known ones; null: nobody knows.
 */
export interface NetworkOverview {
  id: string;
  key: string;
  name: string;
  players: number | null;
  /** `players` is the last that was known: no node of the network answers. */
  old: boolean;
  nodes: {
    id: string;
    name: string;
    /** false with no `disconnectedSince` for one whose install has not been run yet. */
    connected: boolean;
    disconnectedSince: number | null;
    /** As in NetworkNodeState. */
    cloudnetAlive: boolean | null;
    local: boolean;
    services: number | null;
    /** `services` is the last that was known of it. */
    old: boolean;
  }[];
}

export const EMPTY_NETWORK_STATE: NetworkState = Object.freeze({
  readAt: null,
  stale: true,
  problem: null,
  bridge: null,
  nodes: [],
  links: [],
  tasks: [],
  services: [],
  remembered: [],
  players: null,
  playersCut: false,
});
