/**
 * A network's cluster (#63) as its Nodes tab gets it, and what a change of
 * it goes through. Every text in it that a node said is plain by then.
 *
 * This file imports nothing, so client components may import it.
 */

/** connect: a node joins, or is connected again. apply: peers and entries once more, without a restart. */
export type ClusterJobKind = "connect" | "apply" | "remove" | "standalone";

/**
 * The steps, by kind, in their order. Each can be done again, so a change
 * that failed is started anew and passes over what is done.
 */
export const CLUSTER_STEPS = {
  connect: ["check", "tunnel", "handshake", "members", "node", "whole"],
  apply: ["check", "tunnel", "members"],
  remove: ["drain", "stop", "members", "node", "record"],
  standalone: ["check", "node", "tunnel"],
} as const satisfies Record<ClusterJobKind, readonly string[]>;

/** Why a change of a cluster does not go on: each has its own text (error-text.ts). */
export const CLUSTER_CODES = [
  "CLUSTER_BUSY",
  "CLUSTER_RESTART_UNCONFIRMED",
  "CLUSTER_IS_FIRST",
  "CLUSTER_NODE_OFFLINE",
  "CLUSTER_NO_ENDPOINT",
  "CLUSTER_BAD_ENDPOINT",
  "CLUSTER_SAME_ENDPOINT",
  "CLUSTER_SAME_KEY",
  "CLUSTER_NO_RANGE",
  "CLUSTER_RANGE_USED",
  "CLUSTER_NO_HANDSHAKE",
  "CLUSTER_FIRST_NOT_BACK",
  "CLUSTER_NOT_BACK",
  "CLUSTER_NOT_REGISTERED",
  "CLUSTER_NOT_WHOLE",
  "CLUSTER_NODE_FAILED",
  "CLUSTER_BACKUP_RUNS",
  "CLUSTER_NOT_ALONE",
  "CLUSTER_NOT_IN_ONE",
  "CLUSTER_NOT_REMOVING",
  "CLUSTER_INTERRUPTED",
  "CLUSTER_RIGHT_LOST",
  "NODE_IN_CLUSTER",
] as const;
export type ClusterCode = (typeof CLUSTER_CODES)[number];

/**
 * alone: it is in no cluster. joining: on its way in, its CloudNet is still
 * its own. connected, apart: in the cluster, and the others hear from it or not.
 * draining: it takes no new services, and is on its way out. unknown: no
 * node of the cluster could be asked.
 */
export type NodeLink = "alone" | "joining" | "connected" | "apart" | "draining" | "unknown";

export interface ClusterEndpoint {
  host: string;
  port: number;
  /** An admin set it; else it is the address the node last called the panel from. */
  set: boolean;
}

export interface ClusterNodeView {
  id: string;
  name: string;
  link: NodeLink;
  /** It was away when the cluster changed, and still has what was before. */
  outdated: boolean;
  /** Its key was taken away, and the others shut it out (ClusterView.stillIn). Its record stays until it is removed. */
  revoked: boolean;
  /** The one the others are connected to: its tasks and groups are the network's. */
  first: boolean;
  /** It can be connected now, as far as the panel knows; its button is offered. */
  canConnect: boolean;
  /** Both only for who manages nodes; null for everyone else. */
  address: string | null;
  endpoint: ClusterEndpoint | null;
  /** On the panel's own machine (#64): the ports of its services. Also only for who manages nodes. */
  local: { servicePorts: readonly [from: number, to: number] } | null;
}

/**
 * A service the network's other nodes cannot reach, or the whole internet
 * can. loopback: it listens on 127.0.0.1. port: its port is none a node lets
 * the others at. open: a server, not a proxy, at an address of the machine
 * that is not the cluster's: whoever reaches it can be any player.
 */
export interface ServiceReach {
  service: string;
  problem: "loopback" | "port" | "open";
}

export interface ClusterJobView {
  id: string;
  kind: ClusterJobKind;
  nodeId: string | null;
  nodeName: string;
  step: string;
  state: "running" | "failed" | "done";
  /** Waits for services to go: a person can stop the wait, or the removal. */
  waiting: boolean;
  startedAt: string;
  error: string | null;
  errorNodes: string[];
  /** Of a removal: the tasks that only that node could run, and nobody gave another one yet. */
  orphans: OrphanView[];
}

/**
 * A task that can start nowhere, as every node it is tied to has left.
 * `commands` gives it another one in CloudNet's console; null where the panel
 * knows none to name, or where the task's name would mean other tasks too.
 */
export interface OrphanView {
  task: string;
  commands: string[] | null;
}

export interface ClusterView {
  nodes: ClusterNodeView[];
  job: ClusterJobView | null;
  reach: ServiceReach[];
  /** A node that could not shut a revoked one out yet: because it is away (`online` false), or it did not do it when asked. */
  stillIn: { node: string; online: boolean; revoked: string }[];
  /**
   * The cluster came apart: `keep` runs on as it is, and each of `restart`
   * has to be connected again, which restarts it. Until then each side has
   * services of its own.
   */
  split: { keep: string[]; restart: string[] } | null;
  /** Tasks that are on one node only: it was away when they were deleted on the others. */
  leftover: { node: string; tasks: string[] }[];
  /** Static tasks of a cluster that are tied to no node: one may start where its files are not. */
  loose: string[];
  /** Tasks that can start nowhere, without those the job names. */
  orphans: OrphanView[];
  /** More than one node is in the cluster. */
  clustered: boolean;
  /** The one node left of a cluster still listens on its private address: it can go back to 127.0.0.1. */
  canStandalone: boolean;
  /** What takes CloudNet off a removed node; null while the panel has no https address, and for who does not manage nodes. */
  uninstall: string | null;
}

/** A service on a node that is to be removed. */
export interface LeavingService {
  name: string;
  /** Its files are on that machine alone, and stay there. */
  static: boolean;
  stopped: boolean;
}

export interface RemovalView {
  services: LeavingService[];
  /** The list is as it is now; false: the last that was known, or nothing is. */
  known: boolean;
  /** It is in a cluster with others, so its services may go on there: it is drained first. */
  drains: boolean;
  online: boolean;
  /** Backups of static services that lie on it: out of the panel's reach once it is removed. */
  backups: number;
}
