import "server-only";

import { isTemplatePart, type TemplateRef } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { cloudnetCommand, cloudnetIdentity } from "./cloudnet-client";
import { clusterSeenBy } from "./cluster-cloudnet";
import { clusterNodesOf } from "./cluster-nodes";
import { assertStillHolding } from "./network-access";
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
 */

/** The storage each node has its own of. Any other is one place for all nodes. */
export const LOCAL_STORAGE = "local";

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

/**
 * The other nodes as the CloudNet that sends sees them. It takes one that
 * was cut off for connected for minutes, so a node whose runner is away
 * counts as away too.
 */
async function othersOf({ access, node }: TemplatePlace): Promise<TemplateCopy> {
  const own = await cloudnetIdentity(node.id);
  const connected = new Set((await clusterSeenBy(node.id)).filter((seen) => seen.ready).map((seen) => seen.cloudnetId));
  connected.delete(own);
  const to: TemplateCopy = { nodes: [], away: [] };
  for (const other of await clusterNodesOf(access.id)) {
    if (other.id === node.id || other.state !== "active") continue;
    const id = other.online ? (other.cluster?.cloudnetId ?? (await cloudnetIdentity(other.id).catch(() => null))) : null;
    to[id !== null && connected.has(id) ? "nodes" : "away"].push(other.name);
  }
  return to;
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
    const to = await othersOf(place);
    if (to.nodes.length === 0) throw new HttpError(409, "No other node of the network is connected to this one", "NO_OTHER_NODE");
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
      });
      return true;
    });
    return to;
  });
}
