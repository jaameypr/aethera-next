import "server-only";

import { CLOUDNET_NODE_ID } from "@/host/protocol/cloudnet";
import { inRange, rangeTaken, type ClusterStatus } from "@/host/protocol/cluster";
import { HttpError } from "@/lib/api/errors";
import { cloudnetIdentity, forgetCloudnetIdentities } from "./cloudnet-client";
import { clusterLiveAt, tieStatics } from "./cluster-cloudnet";
import { startJob, type JobHandle } from "./cluster-job";
import {
  at,
  CLUSTER_WAITS,
  clusterIdOf,
  configFor,
  markOutdated,
  putPeers,
  restartWith,
  statusOf,
  tellMember,
  until,
} from "./cluster-members";
import {
  checkEndpoints,
  checkKeys,
  clusterNodesOf,
  ClusterProblem,
  firstNode,
  isActiveMember,
  isMember,
  setNodeCluster,
  type ClusterNode,
} from "./cluster-nodes";
import { claimAddress, claimRange, rangeOf } from "./cluster-range";

/**
 * A node joins its network's cluster (#63), or is connected again.
 *
 * It was installed like any other: a CloudNet of its own on 127.0.0.1.
 * Connecting it restarts its CloudNet, and, for the network's second node,
 * the first one's too, so a person asks for it and confirms that. The steps,
 * each of which changes nothing it finds done:
 *
 *   check      every node involved is there, says its key and what its
 *              machine uses; the network has a range none of them uses, and
 *              each node an address in it
 *   tunnel     each node gets the others as WireGuard peers
 *   handshake  they reach each other. Up to here no CloudNet was touched
 *   members    the second node's partner starts again as a cluster's node,
 *              listening at its private address and not before WireGuard is
 *              up; it must run first, as its tasks and groups are kept. In a
 *              cluster that is one already, the members are told while they
 *              run. The static tasks of the second node's partner are tied to
 *              it, as their files are only there
 *   node       the node itself starts again, and connects to them
 *   whole      every node hears from every other one
 *
 * CloudNet's listener goes from 127.0.0.1 to an address only WireGuard's
 * interface has, and the firewall denies what no rule allows: there is no
 * moment at which it can be reached from outside.
 *
 * Connecting is also what heals a cluster whose nodes lost each other
 * (cluster-whole.ts): the one that is connected again restarts, the others
 * run on and take it in. CloudNet has a setting that makes the nodes try
 * again by themselves (cloudnet.max.node.disconnect.millis). It is left as it
 * is, off: with it they say READY of each other again while both stay the
 * head, and a fault nobody sees is worse than one the Nodes tab names.
 */

/** How often another range is tried when a node does not take the one chosen. */
const RANGE_TRIES = 5;

const names = (nodes: ClusterNode[]) => nodes.map((n) => n.name);

/** Who takes part when `nodeId` is connected, or why it cannot be now. */
function partners(nodes: ClusterNode[], nodeId: string): { node: ClusterNode; others: ClusterNode[] } {
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) throw new HttpError(404, "Node not found", "NODE_NOT_FOUND");
  const members = nodes.filter((n) => n.id !== node.id && isActiveMember(n));
  const first = firstNode(nodes);
  if (members.length === 0 && (!first || first.id === node.id)) {
    throw new ClusterProblem("CLUSTER_IS_FIRST", `Node ${node.name} is the one the others are connected to: connect another node`, [node.name]);
  }
  const others = members.length > 0 ? members : [first!];
  const all = [...others, node];
  const local = all.filter((n) => n.local);
  if (local.length) {
    throw new ClusterProblem("CLUSTER_LOCAL_NODE", `The panel does not set up a cluster on its own machine (${names(local).join(", ")})`, names(local));
  }
  const away = all.filter((n) => !n.online);
  if (away.length) throw new ClusterProblem("CLUSTER_NODE_OFFLINE", `Not connected to the panel: ${names(away).join(", ")}`, names(away));
  checkEndpoints(all);
  return { node, others };
}

export async function connectNode(networkId: string, nodeId: string, actorId: string): Promise<void> {
  const { node } = partners(await clusterNodesOf(networkId), nodeId);
  await startJob(networkId, actorId, { kind: "connect", nodeId: node.id, nodeName: node.name }, (job) => connect(networkId, nodeId, job));
}

async function connect(networkId: string, nodeId: string, job: JobHandle): Promise<void> {
  await job.step("check");
  // As they are now that the network's cluster is this job's alone.
  const { node: asked, others: before } = partners(await clusterNodesOf(networkId), nodeId);
  const wasMember = isMember(asked);
  const clusterId = await clusterIdOf(networkId);
  const { all, range } = await placed(networkId, asked, before, job);
  const node = all.find((n) => n.id === asked.id)!;
  const others = all.filter((n) => n.id !== asked.id);

  await job.step("handshake");
  await shakeHands(node, others, range);

  await job.step("members");
  for (const member of others) {
    if (isMember(member)) {
      await at(member, () => tellMember(networkId, member, all, clusterId));
      continue;
    }
    // The network's first node, whose CloudNet was on its own until now.
    if (!(await at(member, () => restartWith(member, configFor(member, all, clusterId, true), member.cluster!.address)))) {
      await restartWith(member, null, "127.0.0.1").catch((err: unknown) =>
        console.error(`[networks] CloudNet on node ${member.name} was not put back on its own:`, err),
      );
      throw new ClusterProblem("CLUSTER_FIRST_NOT_BACK", `CloudNet on node ${member.name} did not come back with its new address`, [member.name]);
    }
    member.cluster = { ...member.cluster!, state: "member", outdated: false };
    await setNodeCluster(networkId, member.id, member.cluster);
  }

  // Up to now every file of a static service is on the one node there was.
  if (!wasMember && others.length === 1) {
    const [only] = others;
    const tied = await tieStatics(only.id, only.cluster!.cloudnetId!).catch((err: unknown) => {
      // The page names them then.
      console.warn(`[networks] The static tasks on node ${only.name} were not all tied to it:`, err);
      return [];
    });
    if (tied.length) job.log({ tied });
  }

  await job.step("node");
  const back = await at(node, () => restartWith(node, configFor(node, all, clusterId, true), node.cluster!.address));
  // Its name in CloudNet may be another now.
  forgetCloudnetIdentities(node.id);
  if (!back) {
    if (!wasMember) {
      await restartWith(node, null, "127.0.0.1").catch((err: unknown) =>
        console.error(`[networks] CloudNet on node ${node.name} was not put back on its own:`, err),
      );
    }
    throw new ClusterProblem("CLUSTER_NOT_BACK", `CloudNet on node ${node.name} did not come back with its new address`, [node.name]);
  }
  node.cluster = { ...node.cluster!, state: "member", outdated: false };
  await setNodeCluster(networkId, node.id, node.cluster);

  await job.step("whole");
  let apart: string[] = [];
  const whole = await until(CLUSTER_WAITS.wholeMs, async () => {
    const missing = new Set<string>();
    for (const seen of await Promise.all(all.map((one) => clusterLiveAt(one.id)))) {
      const ready = new Set(seen.filter((one) => one.ready).map((one) => one.cloudnetId));
      for (const other of all) if (!ready.has(other.cluster!.cloudnetId!)) missing.add(other.name);
    }
    apart = [...missing];
    return apart.length === 0;
  });
  if (!whole) {
    const about = apart.length ? apart : [node.name];
    throw new ClusterProblem("CLUSTER_NOT_WHOLE", `Not every node is connected to every other: ${about.join(", ")}`, about);
  }
}

/**
 * The nodes with their keys, CloudNet's names of them and an address each,
 * and the tunnel between them. While the network has no cluster yet, a
 * range one of them does not take is replaced by another; one that is in
 * use by a cluster stays, as its nodes would all have to move at once.
 */
async function placed(
  networkId: string,
  asked: ClusterNode,
  others: ClusterNode[],
  job: JobHandle,
): Promise<{ all: ClusterNode[]; range: string }> {
  const nodes = [...others, asked];
  const said = await statusOf(nodes);
  // A config a failed try left behind holds its address in place as well.
  const fixed = nodes.some((n, i) => isMember(n) || said[i].config.mode === "cluster");
  checkKeys(await clusterNodesOf(networkId), nodes, said.map((s) => s.publicKey));
  // Where a node is reached is in no range either, though only the others may route there.
  const using = nodes.map((n, i) => ({ name: n.name, used: [...said[i].used, `${n.endpoint!.host}/32`] }));
  const ids = await cloudnetIds(nodes, said);
  const refused = new Set<string>();
  let range = await rangeOf(networkId);
  for (;;) {
    if (range === null || (!fixed && (refused.has(range) || using.some(({ used }) => rangeTaken(range!, used))))) {
      range = await claimRange(networkId, using, refused);
    }
    const all: ClusterNode[] = [];
    for (const [i, node] of nodes.entries()) {
      const address = node.cluster && inRange(node.cluster.address, range) ? node.cluster.address : await claimAddress(networkId, range);
      const cluster = { state: node.cluster?.state ?? ("joining" as const), address, publicKey: said[i].publicKey, cloudnetId: ids[i], outdated: node.cluster?.outdated ?? false };
      // It was on its way out, and is wanted again.
      if (node.id === asked.id && cluster.state === "leaving") cluster.state = "member";
      await setNodeCluster(networkId, node.id, cluster);
      all.push({ ...node, cluster });
    }
    await job.step("tunnel");
    try {
      await putPeers(all, all, range);
      return { all, range };
    } catch (err) {
      if (!(err instanceof ClusterProblem) || err.code !== "CLUSTER_RANGE_USED") throw err;
      refused.add(range);
      if (fixed || refused.size >= RANGE_TRIES) throw err;
    }
  }
}

/** CloudNet's name of each node in the cluster: its own, or the panel's name of it where two have the same. */
async function cloudnetIds(nodes: ClusterNode[], said: ClusterStatus[]): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, node] of nodes.entries()) {
    const config = said[i].config;
    const own =
      node.cluster?.cloudnetId ?? (config.mode === "cluster" ? config.self : await at(node, () => cloudnetIdentity(node.id)));
    const taken = new Set(ids.map((id) => id.toLowerCase()));
    const free = [own, node.name, `${node.name}-${node.id.slice(-6)}`].find((id) => CLOUDNET_NODE_ID.test(id) && !taken.has(id.toLowerCase()));
    if (!free) throw new ClusterProblem("CLUSTER_NODE_FAILED", `Node ${node.name} has no name of its own in CloudNet`, [node.name]);
    ids.push(free);
  }
  return ids;
}

/** Live: WireGuard makes a new one every two minutes while anything goes through. */
const HANDSHAKE_LIVE_SECONDS = 180;

async function shakeHands(node: ClusterNode, others: ClusterNode[], range: string): Promise<void> {
  let missing = others;
  const met = await until(CLUSTER_WAITS.handshakeMs, async () => {
    const [status] = await statusOf([node]);
    const live = new Set(
      status.wireguard?.range === range && status.wireguard.up
        ? status.wireguard.peers.flatMap((p) => (p.handshakeSeconds !== null && p.handshakeSeconds < HANDSHAKE_LIVE_SECONDS ? [p.publicKey] : []))
        : [],
    );
    missing = others.filter((other) => !live.has(other.cluster!.publicKey!));
    return missing.length === 0;
  });
  if (met) return;
  throw new ClusterProblem(
    "CLUSTER_NO_HANDSHAKE",
    `Node ${node.name} and ${names(missing).join(", ")} do not reach each other over WireGuard`,
    [node.name, ...names(missing)],
  );
}

/**
 * Gives every member the peers and the entries of the cluster once more,
 * without a restart: after an endpoint changed, and for one that was away
 * when a node left. Those that are away again stay marked.
 */
export async function applyCluster(networkId: string, actorId: string): Promise<void> {
  if (!(await clusterNodesOf(networkId)).some(isActiveMember)) throw new ClusterProblem("CLUSTER_NOT_IN_ONE", "The network has no cluster");
  await startJob(networkId, actorId, { kind: "apply", nodeId: null, nodeName: "" }, async (job) => {
    await job.step("check");
    const members = (await clusterNodesOf(networkId)).filter(isActiveMember);
    const range = await rangeOf(networkId);
    if (range === null) throw new ClusterProblem("CLUSTER_NO_RANGE", "The network has no private range");
    checkEndpoints(members);
    const clusterId = await clusterIdOf(networkId);
    const there = members.filter((n) => n.online);
    const away = members.filter((n) => !n.online);
    for (const node of away) await markOutdated(networkId, node);
    job.note(names(away));
    if (there.length === 0) throw new ClusterProblem("CLUSTER_NODE_OFFLINE", "No node of the cluster is connected to the panel", names(away));
    await job.step("tunnel");
    // First, as a node takes no entry for one that is no peer.
    await putPeers(there, members, range);
    await job.step("members");
    for (const node of there) await at(node, () => tellMember(networkId, node, members, clusterId));
  });
}
