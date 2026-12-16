import "server-only";

import { isTemplatePart, type TemplateRef } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { cloudnetCommand, cloudnetIdentity } from "./cloudnet-client";
import { clusterLiveAt, maybeConnectedTo } from "./cluster-cloudnet";
import { clusterNodesOf, type ClusterNode } from "./cluster-nodes";
import { stillLetIn } from "./cluster-shut-out";
import { assertStillHolding } from "./network-access";
import { assertNoLinks, LOCAL_STORAGE } from "./template-links";
import { asTransfer, assertNoTransfer } from "./template-transfers";
import { assertTemplate, loggedChange, templateName, type TemplatePlace } from "./templates.service";

/**
 * A template copied from one node of a cluster to the others. CloudNet never
 * does that by itself: each node has the templates of the storage `local` on
 * its own disk, and a service is made of those of the node it starts on.
 *
 * `cluster push templates` replaces the whole template on every node that is
 * connected, what is only there included. So it goes out when a person says
 * so, and never after each save.
 *
 * CloudNet decides where it goes: to whoever it is connected to, not to the
 * nodes the panel has in mind. Templates hold secrets (the forwarding key,
 * passwords of databases), so it is not sent while anybody else could get it.
 */

/** The one command this sends. Its names have the checked form: nothing in them could be read as more of it. */
export function pushCommand({ storage, prefix, name }: TemplateRef): string {
  if (storage !== LOCAL_STORAGE || !isTemplatePart(prefix) || !isTemplatePart(name)) throw new Error("Not a template a node has its own of");
  return `cluster push templates ${storage}:${prefix}/${name}`;
}

export interface TemplateCopy {
  /** The names of the nodes it was sent to. */
  nodes: string[];
  /** Those that are away: nothing reaches them, now or when they are back. */
  away: string[];
}

/** What CloudNet says of its cluster, or nothing is sent. */
async function said<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } catch (err) {
    console.warn("[networks] CloudNet did not say who it is connected to, so no template was copied:", err);
    throw new HttpError(409, "CloudNet did not say which nodes it is connected to, so nothing was copied", "PEERS_UNKNOWN");
  }
}

/** The network's active nodes, each with CloudNet's name of it where that is known. */
async function activeNodes(networkId: string): Promise<{ node: ClusterNode; cloudnetId: string | null }[]> {
  const active = (await clusterNodesOf(networkId)).filter((one) => one.state === "active");
  return Promise.all(
    active.map(async (node) => ({
      node,
      cloudnetId: node.cluster?.cloudnetId ?? (node.online ? await cloudnetIdentity(node.id).catch(() => null) : null),
    })),
  );
}

/**
 * Fails while the template could reach somebody else than the network's
 * active nodes: one whose access was revoked and that this node has not shut
 * out yet, or any other this CloudNet is connected to. Who is active is read
 * after CloudNet was asked, so a revoke meanwhile counts.
 */
async function assertOnlyOurs({ access, node }: TemplatePlace): Promise<void> {
  const own = await said(cloudnetIdentity(node.id));
  const connected = await said(maybeConnectedTo(node.id));
  if (!connected.includes(own)) await said(Promise.reject(new Error("It does not name itself")));
  const ours = new Set((await activeNodes(access.id)).map((one) => one.cloudnetId));
  if ((await stillLetIn(access.id)).some((one) => one.nodeId === node.id)) {
    throw new HttpError(409, "This node may still let a revoked node in, and the copy would go there too", "REVOKED_NOT_SHUT_OUT");
  }
  if (connected.some((id) => id !== own && !ours.has(id))) {
    throw new HttpError(409, "CloudNet may be connected to a node that is no active one of this network, and the copy would go there too", "STRANGE_NODE");
  }
}

/** The other nodes as the CloudNet that sends sees them: it reaches those it hears from. */
async function othersOf({ access, node }: TemplatePlace): Promise<{ to: TemplateCopy; reached: ClusterNode[] }> {
  const heard = new Set((await said(clusterLiveAt(node.id))).filter((seen) => seen.ready).map((seen) => seen.cloudnetId));
  const to: TemplateCopy = { nodes: [], away: [] };
  const reached: ClusterNode[] = [];
  for (const { node: other, cloudnetId } of await activeNodes(access.id)) {
    if (other.id === node.id) continue;
    const there = cloudnetId !== null && heard.has(cloudnetId);
    to[there ? "nodes" : "away"].push(other.name);
    if (there) reached.push(other);
  }
  return { to, reached };
}

/**
 * Has the template's node send it to the others. CloudNet packs and sends it
 * after it has answered, and says of no node that it has arrived.
 */
export async function copyTemplate(place: TemplatePlace, actorId: string): Promise<TemplateCopy> {
  const { access, node, ref } = place;
  if (ref.storage !== LOCAL_STORAGE) {
    throw new HttpError(409, "All nodes use this storage together: there is nothing to copy", "STORAGE_SHARED");
  }
  const command = pushCommand(ref);
  return asTransfer(node.id, { kind: "push", template: templateName(ref) }, async () => {
    await assertTemplate(place);
    // Again right before it is sent; here, so that a refusal is no entry in the log.
    await assertOnlyOurs(place);
    const { to, reached } = await othersOf(place);
    if (to.nodes.length === 0) throw new HttpError(409, "No other node of the network is connected to this one", "NO_OTHER_NODE");
    // Each of the others deletes its own before it takes this one. And here, CloudNet packs none
    // that holds a link to a folder, and says so to nobody.
    await Promise.all([node, ...reached].map((one) => assertNoLinks(one, ref)));
    // What is written to the same template there would be gone, or half of it.
    for (const other of await clusterNodesOf(access.id)) {
      if (other.id === node.id) continue;
      try {
        assertNoTransfer(other.id);
      } catch {
        throw new HttpError(409, "A template transfer is under way on one of the other nodes", "OTHER_NODE_BUSY");
      }
    }
    await loggedChange(place, "NETWORK_TEMPLATE_COPIED", actorId, { ...to }, async () => {
      await cloudnetCommand(node.id, command, async () => {
        await assertStillHolding(access.id, actorId, "network.templates");
        await assertOnlyOurs(place);
      });
      return true;
    });
    return to;
  });
}
