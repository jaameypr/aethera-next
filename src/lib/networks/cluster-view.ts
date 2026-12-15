import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type ClusterJob } from "@/lib/db/models/network";
import { NodeModel } from "@/lib/db/models/node";
import { HttpError } from "@/lib/api/errors";
import { cloudnetUninstallCommand } from "@/lib/nodes/setup";
import { clusterSeenBy, looseStatics, serviceReach, type SeenNode } from "./cluster-cloudnet";
import { applyCluster } from "./cluster-connect";
import { settled } from "./cluster-job";
import { clusterNodesOf, ClusterProblem, firstNode, isMember, parseEndpoint, type ClusterNode } from "./cluster-nodes";
import type { ClusterJobView, ClusterNodeView, ClusterView, NodeLink, ServiceReach } from "./cluster-types";
import { logNetworkAction } from "./network-log";

/** A network's cluster for its Nodes tab (#63), and where its nodes reach each other. */

interface Seen {
  /** The cluster as one of its nodes sees it; null: none of them said. */
  nodes: SeenNode[] | null;
  reach: ServiceReach[];
  loose: string[];
}
const NOTHING_SEEN: Seen = { nodes: null, reach: [], loose: [] };

/** As old as what CloudNet said may be, and how long the page waits for it. */
const SEEN_FRESH_MS = 10_000;
const SEEN_WAIT_MS = 4_000;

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

/** Asks the members one after the other, until one answers. */
async function look(members: ClusterNode[]): Promise<Seen> {
  const addresses = new Map(members.flatMap((n) => (n.cluster?.cloudnetId ? [[n.cluster.cloudnetId, n.cluster.address] as const] : [])));
  for (const member of members) {
    if (member.state !== "active" || !member.online) continue;
    try {
      const nodes = await clusterSeenBy(member.id);
      const [reach, loose] = await Promise.all([
        serviceReach(member.id, addresses).catch(() => []),
        members.length > 1 ? looseStatics(member.id).catch(() => []) : [],
      ]);
      return { nodes, reach, loose };
    } catch {
      // The next one may answer.
    }
  }
  return NOTHING_SEEN;
}

/** What CloudNet last said of the cluster: asked again when that is old, and waited for only while nothing is known. */
async function seenOf(networkId: string, members: ClusterNode[], job: ClusterJob | null): Promise<Seen> {
  if (members.length === 0) return NOTHING_SEEN;
  const kept = (globalThis.aetheraClustersSeen ??= new Map());
  const of = JSON.stringify([job?.id, job?.state, members.map((n) => [n.id, n.cluster?.state])]);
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

function linkOf(node: ClusterNode, members: ClusterNode[], seen: SeenNode[] | null): NodeLink {
  if (!node.cluster) return "alone";
  if (node.cluster.state === "joining") return "joining";
  if (node.cluster.state === "leaving") return "draining";
  if (seen === null) return "unknown";
  const said = seen.find((one) => one.cloudnetId === node.cluster!.cloudnetId);
  if (said?.draining) return "draining";
  if (!said?.ready) return "apart";
  // The one that was asked sees itself: it is connected if it sees another, or is the only one.
  const others = members.filter((n) => n.id !== node.id);
  return others.length === 0 || seen.some((one) => one.ready && one.cloudnetId !== said.cloudnetId) ? "connected" : "apart";
}

function jobView(job: ClusterJob | null): ClusterJobView | null {
  // What is done and left nothing open needs no word, but a removal has the command for the machine.
  if (!job || (job.state === "done" && job.errorNodes.length === 0 && (job.kind !== "remove" || job.step === "cancelled"))) return null;
  return {
    kind: job.kind,
    nodeId: job.nodeId?.toString() ?? null,
    nodeName: job.nodeName,
    step: job.step,
    state: job.state,
    waiting: job.state === "running" && job.kind === "remove" && job.step === "drain" && !job.asked,
    startedAt: new Date(job.startedAt).toISOString(),
    error: job.error,
    errorNodes: [...job.errorNodes],
  };
}

/** The cluster as the network's Nodes tab shows it. `manage`: the reader holds nodes.manage, and gets addresses too. */
export async function clusterView(networkId: string, options: { manage: boolean }): Promise<ClusterView> {
  await connectDB();
  const [nodes, network] = await Promise.all([
    clusterNodesOf(networkId),
    NetworkModel.findById(networkId).select("cluster.job").lean<{ cluster?: { job?: ClusterJob | null } }>(),
  ]);
  const job = settled(network?.cluster?.job);
  const members = nodes.filter(isMember);
  const seen = await seenOf(networkId, members, job);
  const first = firstNode(nodes);
  const others = (node: ClusterNode) => nodes.some((n) => n.id !== node.id && n.state === "active" && n.cluster?.state !== "leaving");
  const inIt = nodes.filter((n) => n.cluster !== null);
  return {
    nodes: nodes.map((node): ClusterNodeView => {
      const link = linkOf(node, members, seen.nodes);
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
          !node.local &&
          // One whose removal ended half way, or that was told to drain by hand, may be wanted again.
          (["alone", "joining", "apart"].includes(link) || (link === "draining" && job?.state !== "running")) &&
          others(node) &&
          (first?.id !== node.id || members.length > 1),
        address: options.manage ? (node.cluster?.address ?? null) : null,
        endpoint: options.manage ? node.endpoint : null,
      };
    }),
    job: jobView(job),
    reach: seen.reach,
    loose: seen.loose,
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
  const endpoint = input === null ? null : parseEndpoint(input.host, input.port);
  const nodes = await clusterNodesOf(networkId);
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  const twin = endpoint && nodes.find((n) => n.id !== node.id && n.endpoint?.host === endpoint.host && n.endpoint.port === endpoint.port);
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
