import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type ClusterJob, type OrphanTask } from "@/lib/db/models/network";
import { NodeModel } from "@/lib/db/models/node";
import { HttpError } from "@/lib/api/errors";
import { cloudnetUninstallCommand } from "@/lib/nodes/setup";
import { clusterLiveAt, newHomeCommands, orphansOf, serviceReach, tasksAt, type SeenNode } from "./cluster-cloudnet";
import { applyCluster } from "./cluster-connect";
import { settled } from "./cluster-job";
import { stillLetIn } from "./cluster-shut-out";
import { clusterNodesOf, ClusterProblem, firstNode, isMember, parseEndpoint, type ClusterNode } from "./cluster-nodes";
import type { ClusterJobView, ClusterNodeView, ClusterView, NodeLink, OrphanView, ServiceReach } from "./cluster-types";
import { rangeOf } from "./cluster-range";
import { caughtUp, groupsOf } from "./cluster-whole";
import { logNetworkAction } from "./network-log";

/** A network's cluster for its Nodes tab (#63), and where its nodes reach each other. */

interface Seen {
  /** The members in groups that are connected (cluster-whole.ts), by their ids; null: none of them said anything. */
  groups: string[][] | null;
  /** Those that answered. */
  said: string[];
  draining: string[];
  reach: ServiceReach[];
  loose: string[];
  leftover: { id: string; tasks: string[] }[];
  /** null: no node said what tasks there are. */
  orphans: OrphanTask[] | null;
  /** CloudNet's name of the node that the tasks were asked of. */
  home: string | null;
}
const NOTHING_SEEN: Seen = { groups: null, said: [], draining: [], reach: [], loose: [], leftover: [], orphans: null, home: null };

/** As old as what CloudNet said may be, and how long the page waits for it: longer than it takes to find a node silent (LIVE). */
const SEEN_FRESH_MS = 10_000;
const SEEN_WAIT_MS = 10_000;

interface Kept {
  /** What it was asked about: another change of the cluster, or another node in it, makes it worthless. */
  of: string;
  at: number;
  seen: Seen;
  reading: Promise<void> | null;
}

declare global {
  var aetheraClustersSeen: Map<string, Kept> | undefined;
}

/**
 * Asks every member: after a cut each side of a cluster takes itself for all
 * of it, and one of them alone would not tell. A revoked one is not one of
 * them any more, whatever its machine still does.
 */
async function look(members: ClusterNode[]): Promise<Seen> {
  const addresses = new Map(members.flatMap((n) => (n.cluster?.cloudnetId ? [[n.cluster.cloudnetId, n.cluster.address] as const] : [])));
  const ranges = new Map(members.flatMap((n) => (n.cluster?.cloudnetId && n.local ? [[n.cluster.cloudnetId, n.local.servicePorts] as const] : [])));
  const asked = await Promise.all(
    members
      .filter((n) => n.state === "active")
      .map(async (n) => {
        const seen: SeenNode[] | null = n.online ? await clusterLiveAt(n.id).catch(() => null) : null;
        return { id: n.id, cloudnetId: n.cluster?.cloudnetId ?? null, seen };
      }),
  );
  const told = caughtUp(asked);
  const said = told.flatMap((one) => (one.seen ? [one.id] : []));
  if (said.length === 0) return NOTHING_SEEN;
  const groups = groupsOf(told);
  const draining = told.flatMap((one) => (told.some((by) => by.seen?.some((n) => n.draining && n.cloudnetId === one.cloudnetId)) ? [one.id] : []));
  // What the cluster is made of, as the node says that the others take for its head.
  const [first, ...rest] = groups[0].filter((id) => said.includes(id));
  if (first === undefined) return { ...NOTHING_SEEN, groups, said, draining };
  const tasksOf = (id: string) => tasksAt(id).catch(() => null);
  const [reach, tasks, ...others] = await Promise.all([serviceReach(first, addresses, ranges).catch(() => []), tasksOf(first), ...rest.map(tasksOf)]);
  const known = new Set(tasks?.map((task) => task.name));
  // Those of the panel, and any other that one of them hears from.
  const there = told.flatMap(({ cloudnetId, seen }) => [cloudnetId, ...(seen ?? []).flatMap((one) => (one.self || one.ready ? [one.cloudnetId] : []))]);
  return {
    groups,
    said,
    draining,
    reach,
    // On a node alone every task is at home.
    loose: told.length > 1 ? (tasks ?? []).flatMap((task) => (task.loose ? [task.name] : [])) : [],
    orphans: tasks && orphansOf(tasks, new Set(there.filter((id) => id !== null))),
    home: told.find((one) => one.id === first)!.seen!.find((one) => one.self)?.cloudnetId ?? null,
    leftover: rest.flatMap((id, i) => {
      const only = tasks ? (others[i] ?? []).flatMap((task) => (known.has(task.name) ? [] : [task.name])) : [];
      return only.length ? [{ id, tasks: only }] : [];
    }),
  };
}

/** What CloudNet last said of the cluster: asked again when that is old, and waited for only while nothing is known. */
async function seenOf(networkId: string, members: ClusterNode[], job: ClusterJob | null): Promise<Seen> {
  if (members.length === 0) return NOTHING_SEEN;
  const kept = (globalThis.aetheraClustersSeen ??= new Map());
  const of = JSON.stringify([job?.id, job?.state, members.map((n) => [n.id, n.state, n.cluster?.state])]);
  let mine = kept.get(networkId);
  if (!mine || mine.of !== of) {
    mine = { of, at: 0, seen: NOTHING_SEEN, reading: null };
    kept.set(networkId, mine);
  }
  if (Date.now() - mine.at < SEEN_FRESH_MS) return mine.seen;
  const entry = mine;
  entry.reading ??= look(members).then((seen) => {
    Object.assign(entry, { seen, at: Date.now(), reading: null });
  });
  if (entry.at === 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([entry.reading, new Promise((resolve) => (timer = setTimeout(resolve, SEEN_WAIT_MS)))]);
    clearTimeout(timer);
  }
  return entry.seen;
}

function linkOf(node: ClusterNode, members: ClusterNode[], seen: Seen): NodeLink {
  if (!node.cluster) return "alone";
  if (node.cluster.state === "joining") return "joining";
  if (node.cluster.state === "leaving") return "draining";
  if (seen.groups === null) return "unknown";
  if (seen.draining.includes(node.id)) return "draining";
  const [main] = seen.groups;
  const alone = members.every((n) => n.id === node.id || n.state !== "active");
  return main.includes(node.id) && (main.length > 1 || alone) ? "connected" : "apart";
}

/** Two sides of the cluster that both run: one of them has to restart. A node that just is not there is no side. */
function splitOf(nodes: ClusterNode[], seen: Seen): ClusterView["split"] {
  const [main, ...others] = (seen.groups ?? []).map((group) => group.filter((id) => seen.said.includes(id))).filter((group) => group.length > 0);
  if (!main || others.length === 0) return null;
  const names = (ids: string[]) => nodes.filter((n) => ids.includes(n.id)).map((n) => n.name);
  return { keep: names(main), restart: names(others.flat()) };
}

function jobView(job: ClusterJob | null, seen: Seen): ClusterJobView | null {
  // What is done and left nothing open needs no word, but a removal has the command for the machine.
  if (!job || job.dismissed || (job.state === "done" && job.errorNodes.length === 0 && (job.kind !== "remove" || job.step === "cancelled"))) return null;
  const open = (one: OrphanTask) => seen.orphans === null || seen.orphans.some(({ task }) => task === one.task);
  return {
    id: job.id,
    kind: job.kind,
    nodeId: job.nodeId?.toString() ?? null,
    nodeName: job.nodeName,
    step: job.step,
    state: job.state,
    waiting: job.state === "running" && job.kind === "remove" && job.step === "drain" && !job.asked,
    startedAt: new Date(job.startedAt).toISOString(),
    error: job.error,
    errorNodes: [...job.errorNodes],
    orphans: (job.orphans ?? []).filter(open).map(orphanView(seen.home)),
  };
}

const orphanView =
  (home: string | null) =>
  ({ task, gone }: OrphanTask): OrphanView => ({ task, commands: home === null ? null : newHomeCommands(task, home, gone) });

/** The cluster as the network's Nodes tab shows it. `manage`: the reader holds nodes.manage, and gets addresses too. */
export async function clusterView(networkId: string, options: { manage: boolean }): Promise<ClusterView> {
  await connectDB();
  const [nodes, network, letIn] = await Promise.all([
    clusterNodesOf(networkId),
    NetworkModel.findById(networkId).select("cluster.job cluster.range").lean<{ cluster?: { job?: ClusterJob | null; range?: string | null } }>(),
    stillLetIn(networkId),
  ]);
  const job = settled(network?.cluster?.job);
  const members = nodes.filter(isMember);
  // The last node of a cluster that is on its own again still has the tasks of those that left.
  const active = nodes.filter((n) => n.state === "active");
  const alone = active.length === 1 && network?.cluster?.range ? active : [];
  const seen = await seenOf(networkId, members.length > 0 ? members : alone, job);
  const first = firstNode(nodes);
  const others = (node: ClusterNode) => nodes.some((n) => n.id !== node.id && n.state === "active" && n.cluster?.state !== "leaving");
  const inIt = nodes.filter((n) => n.cluster !== null);
  const shown = jobView(job, seen);
  return {
    nodes: nodes.map((node): ClusterNodeView => {
      const link = linkOf(node, members, seen);
      return {
        id: node.id,
        name: node.name,
        link,
        outdated: node.cluster?.outdated === true,
        revoked: node.state === "revoked",
        first: first?.id === node.id,
        canConnect:
          options.manage &&
          node.online &&
          // One whose removal ended half way, or that was told to drain by hand, may be wanted again.
          (["alone", "joining", "apart"].includes(link) || (link === "draining" && job?.state !== "running")) &&
          // Those the others were lost to run on: restarting them would heal nothing.
          !(link === "apart" && seen.groups?.[0].includes(node.id)) &&
          others(node) &&
          (first?.id !== node.id || members.length > 1),
        address: options.manage ? (node.cluster?.address ?? null) : null,
        endpoint: options.manage ? node.endpoint : null,
        local: options.manage ? node.local : null,
      };
    }),
    job: shown,
    reach: seen.reach,
    stillIn: nodes
      .filter((n) => n.state === "active" && n.cluster !== null)
      .flatMap((n) => letIn.filter((one) => one.nodeId === n.id).map(({ revoked }) => ({ node: n.name, online: n.online, revoked }))),
    split: splitOf(nodes, seen),
    leftover: seen.leftover.flatMap(({ id, tasks }) => nodes.filter((n) => n.id === id).map((n) => ({ node: n.name, tasks }))),
    loose: seen.loose,
    orphans: (seen.orphans ?? []).filter(({ task }) => !shown?.orphans.some((one) => one.task === task)).map(orphanView(seen.home)),
    clustered: members.length > 1,
    canStandalone: options.manage && inIt.length === 1 && inIt[0].online,
    uninstall: options.manage ? cloudnetUninstallCommand() : null,
  };
}

/**
 * Sets where the others reach the node's WireGuard; null: again where it
 * calls the panel from. The members of a cluster are told at once; when that
 * cannot be done now, `told` is false and "apply" is for later.
 */
export async function setNodeEndpoint(
  networkId: string,
  nodeId: string,
  actorId: string,
  input: { host?: unknown; port?: unknown } | null,
): Promise<{ told: boolean }> {
  const endpoint = input === null ? null : parseEndpoint(input.host, input.port, await rangeOf(networkId));
  const nodes = await clusterNodesOf(networkId);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  // One that only called the panel from there is not in the way: checkEndpoints names it.
  const twin = endpoint && nodes.find((n) => n.id !== node.id && n.endpoint?.set && n.endpoint.host === endpoint.host && n.endpoint.port === endpoint.port);
  if (twin) throw new ClusterProblem("CLUSTER_SAME_ENDPOINT", `Node ${twin.name} has this address and port`, [twin.name, node.name]);
  // Before the change, as with every one in this log.
  await logNetworkAction(networkId, "NETWORK_NODE_ENDPOINT", actorId, {
    networkId,
    networkName: await networkName(networkId),
    nodeId: node.id,
    nodeName: node.name,
    endpoint: endpoint ? (endpoint.host.includes(":") ? `[${endpoint.host}]:${endpoint.port}` : `${endpoint.host}:${endpoint.port}`) : null,
  });
  await NodeModel.updateOne({ _id: node.id }, endpoint ? { $set: { wireguardEndpoint: endpoint } } : { $unset: { wireguardEndpoint: 1 } });
  if (!isMember(node) || nodes.filter(isMember).length < 2) return { told: true };
  try {
    await applyCluster(networkId, actorId);
    return { told: true };
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return { told: false };
  }
}

/** The network's name, for an entry in its log. */
export async function networkName(networkId: string): Promise<string> {
  return (await NetworkModel.findById(networkId).select("name").lean<{ name: string }>())?.name ?? "";
}
