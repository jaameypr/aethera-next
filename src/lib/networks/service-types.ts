import type { ServiceKind, ServicePhase } from "./state-types";

/**
 * The services of a network as the panel's routes answer them (#59): what
 * the state says of each, the node by the panel's own name, and the static
 * ones CloudNet does not list now. Texts of CloudNet, plugins and players
 * are in it: shown as text only.
 *
 * Types only, so client components may import this file.
 */
export interface ServiceView {
  name: string;
  /** Its game mode. */
  task: string;
  /** null when that is not known (a static service that is not listed). */
  kind: ServiceKind | null;
  static: boolean;
  /**
   * CloudNet lists it. A static service that is stopped may not be: CloudNet
   * lets go of it, and only the panel's record says that it was there. Its
   * files are still on the node.
   */
  listed: boolean;
  /** All of this is the last that was known of it: its node is away, or CloudNet there. Nothing can be done with it now. */
  old: boolean;
  /** CloudNet's id of this run of it: another one under the same name has another. null when it is not listed. */
  uniqueId: string | null;
  /** null when it is not known. */
  phase: ServicePhase | null;
  /** The panel's node it is (or was last) on; null when the panel does not know it. */
  node: { id: string; name: string; connected: boolean } | null;
  players: number | null;
  maxPlayers: number | null;
  motd: string | null;
  startedAt: number | null;
  cpuPercent: number | null;
  memory: { usedBytes: number; maxBytes: number } | null;
  port: number | null;
  /** How many of its game mode CloudNet keeps running, at least; null when that is not known. */
  minServices: number | null;
  /**
   * It was told to stop, or ends by itself, and has not ended yet: CloudNet
   * goes on saying that it runs until then. `restart`: it is started again
   * after that; `forced`: CloudNet ends it, and kills it when it takes too
   * long.
   */
  stopping: { restart: boolean; forced: boolean } | null;
  /** CloudNet deletes it when it stops, so it cannot restart it; null when that is not known, or it is not listed. */
  autoDelete: boolean | null;
  /**
   * Of one that is not listed: the name CloudNet gives the next service of
   * its game mode. Only when that is its own can it be started from here.
   */
  next: string | null;
}

/** How fresh an answer is, and why it is not: as in NetworkState. */
export interface StateFacts {
  readAt: number | null;
  stale: boolean;
  problem: string | null;
  bridge: boolean | null;
}

/** GET /api/networks/<key>/services */
export interface ServicesAnswer extends StateFacts {
  services: ServiceView[];
}

/** GET /api/networks/<key>/services/<name>: no service when this network has none of that name (any more). */
export interface ServiceAnswer extends StateFacts {
  service: ServiceView | null;
}
