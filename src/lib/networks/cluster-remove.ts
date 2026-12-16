import "server-only";

import { HttpError } from "@/lib/api/errors";
import { nodeClusterStatus, setNodeWireguard, stopNodeCloudnet } from "@/lib/nodes/cloudnet.service";
import type { OrphanTask } from "@/lib/db/models/network";
import { removeNode } from "@/lib/nodes/node.service";
import { countBackupsOfNode } from "./backups-of-node";
import { clusterLiveAt, orphansOf, setDraining, tasksAt } from "./cluster-cloudnet";
import { startJob, type JobHandle } from "./cluster-job";
import type { LeavingService, RemovalView } from "./cluster-types";
import {
  at,
  CLUSTER_WAITS,
  clusterIdOf,
  configFor,
  markOutdated,
  pause,
  restartWith,
  tellMember,
  until,
} from "./cluster-members";
import { clusterNodesOf, ClusterProblem, isActiveMember, isMember, setNodeCluster, wireguardFor, type ClusterNode } from "./cluster-nodes";
import { rangeOf } from "./cluster-range";
import { getNetworkState } from "./network-state";
import type { NetworkState } from "./state-types";

/**
 * A node leaves its network (#63): it takes no new services, the panel
 * waits until those on it have ended (or until a person says not to), its
 * CloudNet is stopped, the others let go of it, and its runner's key is
 * revoked.
 *
 * A node that is dead or was revoked leaves the same way, without the parts
 * only it could do. A member that is away just then is marked: it shuts the
 * node out as soon as it is back (cluster-shut-out.ts), and "apply" gives it
 * the rest.
 *
 *   drain    CloudNet starts nothing new on it; its services end in their
 *            own time. Never for a network's only node, as nothing would
 *            take them over
 *   stop     its CloudNet, with the services still there
 *   members  the peer and the entry, on every other node
 *   node     its own WireGuard
 *   record   its key and its record. From here on it is gone
 */

/** Who has the node as a peer, or may have. A revoked one takes no order any more, and is no one's to tell. */
const memberOthers = (nodes: ClusterNode[], node: ClusterNode) =>
  nodes.filter((n) => n.id !== node.id && n.cluster !== null && n.state !== "revoked");

/** A node of the cluster that can speak for the others: connected to the panel, and not the one that leaves. */
function speaker(nodes: ClusterNode[], node: ClusterNode): ClusterNode | null {
  if (!isMember(node)) return null;
  return nodes.find((n) => n.id !== node.id && n.online && isActiveMember(n)) ?? null;
}

function servicesOn(state: NetworkState, node: ClusterNode): LeavingService[] {
  const own = node.cluster?.cloudnetId ?? state.nodes.find((n) => n.id === node.id)?.cloudnetNode ?? null;
  return state.services
    .filter((s) => s.nodeId === node.id || (own !== null && s.cloudnetNode === own))
    .map((s) => ({ name: s.name, static: s.static, stopped: s.phase === "stopped" }));
}

/** Nothing runs on the node any more, as CloudNet lists it now: what is only still known of one that has ended itself (`old`) is not waited for. */
const isEmptied = (state: NetworkState, node: ClusterNode) =>
  servicesOn({ ...state, services: state.services.filter((s) => !s.old) }, node).every((s) => s.stopped);

const isKnown = (state: NetworkState) => !state.stale && state.problem === null && state.readAt !== null;

function nodeIn(nodes: ClusterNode[], nodeId: string): ClusterNode {
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  return node;
}

/** What a person is told before the node is removed. */
export async function removalOf(networkId: string, nodeId: string): Promise<RemovalView> {
  const nodes = await clusterNodesOf(networkId);
  const node = nodeIn(nodes, nodeId);
  const state = await getNetworkState(networkId);
  return {
    services: servicesOn(state, node),
    known: isKnown(state),
    drains: node.online && speaker(nodes, node) !== null,
    online: node.online,
    backups: await countBackupsOfNode(nodeId),
  };
}

/** Starts the removal. `wait` false: the services on it are not waited for. */
export async function removeFromNetwork(networkId: string, nodeId: string, actorId: string, options: { wait: boolean }): Promise<void> {
  const node = nodeIn(await clusterNodesOf(networkId), nodeId);
  await startJob(networkId, actorId, { kind: "remove", nodeId: node.id, nodeName: node.name }, (job) =>
    remove(networkId, node.id, actorId, options.wait, job),
  );
}

async function remove(networkId: string, nodeId: string, actorId: string, wait: boolean, job: JobHandle): Promise<void> {
  let nodes = await clusterNodesOf(networkId);
  let node = nodeIn(nodes, nodeId);
  if (wait && node.online && speaker(nodes, node)) {
    await job.step("drain");
    if (!(await drained(networkId, nodes, node, job))) {
      job.cancelled();
      return;
    }
    nodes = await clusterNodesOf(networkId);
    node = nodeIn(nodes, nodeId);
  }

  await job.step("stop");
  if (isMember(node)) await setNodeCluster(networkId, node.id, { ...node.cluster!, state: "leaving" });
  if (node.online) {
    await at(node, () => stopNodeCloudnet(node.id));
    const stopped = await until(CLUSTER_WAITS.stopMs, async () => {
      const { cloudnet } = await nodeClusterStatus(node.id);
      return cloudnet === "inactive" || cloudnet === "failed";
    });
    if (!stopped) throw new ClusterProblem("CLUSTER_NODE_FAILED", `CloudNet on node ${node.name} does not stop`, [node.name]);
  }

  await job.step("members");
  const { told, untold } = await letGo(networkId, nodes, node);
  job.note(untold);

  await job.step("node");
  // Best effort: it is a peer of nobody any more, and its uninstall takes the rest away.
  if (node.online && node.cluster) {
    await setNodeWireguard(node.id, null).catch((err: unknown) =>
      console.warn(`[networks] WireGuard on the removed node ${node.name} stays up:`, err),
    );
  }

  job.orphaned(await orphanedBy(nodes, node));

  await job.step("record");
  await removeNode(node.id, actorId, { leaveData: true, leftCluster: true, told });
}

/** The tasks that only the node could run, as another one has them; none when nobody can be asked, and the tab names them later. */
async function orphanedBy(nodes: ClusterNode[], node: ClusterNode): Promise<OrphanTask[]> {
  const own = node.cluster?.cloudnetId;
  const others = nodes.filter((n) => n.id !== node.id && isActiveMember(n));
  const by = others.find((n) => n.online);
  if (!own || !by) return [];
  const there = new Set(others.flatMap((n) => n.cluster!.cloudnetId ?? []));
  const orphans = await tasksAt(by.id).then((tasks) => orphansOf(tasks, there), () => []);
  return orphans.filter(({ gone }) => gone.includes(own));
}

/** Waits until no service runs on the node any more. False: a person took the removal back, and the node is in again. */
async function drained(networkId: string, nodes: ClusterNode[], node: ClusterNode, job: JobHandle): Promise<boolean> {
  const { cloudnetId } = node.cluster!;
  if (!cloudnetId) return true;
  const by = speaker(nodes, node)!;
  const seen = await at(by, () => clusterLiveAt(by.id));
  if (!seen.some((one) => one.cloudnetId === cloudnetId && one.ready)) {
    // On its own: the others do not know its services, so nothing would say when they are gone.
    // And CloudNet answers an order to drain a node it does not reach as if it were done.
    throw new ClusterProblem("CLUSTER_NOT_WHOLE", `Node ${node.name} is not connected to the others, so its services cannot be waited for`, [node.name]);
  }
  await at(by, () => setDraining(by.id, cloudnetId, true));
  await setNodeCluster(networkId, node.id, { ...node.cluster!, state: "leaving" });
  const since = Date.now();
  for (;;) {
    const asked = await job.asked();
    if (asked === "now") return true;
    if (asked === "cancel") {
      await stay(networkId, nodes, node, by, cloudnetId);
      return false;
    }
    const state = await getNetworkState(networkId);
    // Only a list read since then says that nothing is left.
    if (isKnown(state) && state.readAt! >= since) {
      if (isEmptied(state, node)) return true;
      // With its last service it ends its CloudNet, and systemd starts that again: one that takes
      // services, as the flag is gone. Nothing to fail for, the next look asks again.
      if (state.nodes.some((n) => n.id === node.id && !n.draining)) await setDraining(by.id, cloudnetId, true).catch(() => {});
    }
    await pause();
  }
}

/** The node stays after all. With its last service it may have ended its CloudNet itself: where it is not back yet, it is started. */
async function stay(networkId: string, nodes: ClusterNode[], node: ClusterNode, by: ClusterNode, cloudnetId: string): Promise<void> {
  await setNodeCluster(networkId, node.id, { ...node.cluster!, state: "member" });
  const status = await nodeClusterStatus(node.id).catch(() => null);
  if (status === null || status.cloudnet === "active") {
    await at(by, () => setDraining(by.id, cloudnetId, false));
    return;
  }
  const members = nodes.filter((n) => isActiveMember(n) || n.id === node.id);
  const config = configFor(node, members, await clusterIdOf(networkId), true);
  if (!(await at(node, () => restartWith(node, config, node.cluster!.address)))) {
    throw new ClusterProblem("CLUSTER_NOT_BACK", `CloudNet on node ${node.name} did not come back`, [node.name]);
  }
}

/** Takes the node out of every other one's peers and entries. Answers the ids of those that have it no more, and names the others. */
async function letGo(networkId: string, nodes: ClusterNode[], node: ClusterNode): Promise<{ told: string[]; untold: string[] }> {
  if (!node.cluster) return { told: [], untold: [] };
  const others = memberOthers(nodes, node);
  const members = others.filter(isActiveMember);
  const range = await rangeOf(networkId);
  const clusterId = await clusterIdOf(networkId);
  const told: string[] = [];
  const untold: string[] = [];
  for (const other of others) {
    try {
      if (other.state !== "active" || !other.online) throw new Error("It is not connected to the panel");
      // One that never got in has nothing but a tunnel: it gets a new one when it is connected.
      if (other.cluster!.state === "joining" || range === null) {
        await setNodeWireguard(other.id, null);
        told.push(other.id);
        await setNodeCluster(networkId, other.id, null);
        continue;
      }
      // The peer first: from then on the node reaches this one no more.
      await setNodeWireguard(other.id, wireguardFor(other, members, range));
      told.push(other.id);
      await tellMember(networkId, other, members, clusterId);
    } catch (err) {
      console.warn(`[networks] Node ${other.name} still has the removed node ${node.name} as a peer:`, err);
      await markOutdated(networkId, other);
      untold.push(other.name);
    }
  }
  return { told, untold };
}

/**
 * The one node left of a cluster goes back to how a network of one node is:
 * CloudNet on 127.0.0.1, and no WireGuard. It restarts CloudNet, so a person
 * asks for it; until then the node runs on at its private address, which
 * nobody else has a way to.
 */
export async function backToStandalone(networkId: string, actorId: string): Promise<void> {
  const only = (nodes: ClusterNode[]): ClusterNode => {
    const inIt = nodes.filter((n) => n.cluster !== null);
    if (inIt.length === 0) throw new ClusterProblem("CLUSTER_NOT_IN_ONE", "The network has no cluster");
    if (inIt.length > 1) {
      const others = inIt.map((n) => n.name);
      throw new ClusterProblem("CLUSTER_NOT_ALONE", `More than one node is in the cluster: ${others.join(", ")}`, others);
    }
    if (!inIt[0].online) throw new ClusterProblem("CLUSTER_NODE_OFFLINE", `Node ${inIt[0].name} is not connected to the panel`, [inIt[0].name]);
    return inIt[0];
  };
  const node = only(await clusterNodesOf(networkId));
  await startJob(networkId, actorId, { kind: "standalone", nodeId: node.id, nodeName: node.name }, async (job) => {
    await job.step("check");
    const left = only(await clusterNodesOf(networkId));
    await job.step("node");
    if (isMember(left) && !(await at(left, () => restartWith(left, null, "127.0.0.1")))) {
      throw new ClusterProblem("CLUSTER_NOT_BACK", `CloudNet on node ${left.name} did not come back on 127.0.0.1`, [left.name]);
    }
    await job.step("tunnel");
    await at(left, () => setNodeWireguard(left.id, null));
    await setNodeCluster(networkId, left.id, null);
  });
}
