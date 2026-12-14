import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { notFound } from "@/lib/api/errors";
import { FIREWALL_PROTOCOL } from "@/host/protocol/messages";
import type { FirewallState } from "@/host/types";
import { hostFor, LOCAL_HOST_ID } from "@/lib/hosts";
import { isOnline } from "./presence";
import { runnerFactsOf } from "./runner-support";
import { roleOf } from "./roles";
import type { NodeRole } from "@/host/protocol/messages";

/**
 * A node's firewall as the node page shows it: what the firewall's sync on the
 * node applied last, asked of its runner. Null where nothing can be asked: the
 * panel's machine (its firewall is never Aethera's), a CloudNet node (its
 * firewall is its install's), a node that is not active
 * or not online, a runner before FIREWALL_PROTOCOL, or an order that failed.
 */
export async function firewallView(nodeId: string): Promise<{ state: FirewallState | null }> {
  if (nodeId === LOCAL_HOST_ID) return { state: null };
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  // As for its router: a revoked or removed node is not found.
  const node = await NodeModel.findOne({ _id: nodeId, state: { $in: ["pending", "active"] } })
    .select("state role")
    .lean<{ state: string; role?: NodeRole | null }>();
  if (!node) throw notFound("Node not found");
  // A CloudNet node's firewall is its install's, not this sync's: its runner refuses the order (WRONG_ROLE).
  if (roleOf(node) !== "servers") return { state: null };
  if (node.state !== "active" || !isOnline(nodeId)) return { state: null };
  if ((runnerFactsOf(nodeId)?.protocol ?? FIREWALL_PROTOCOL) < FIREWALL_PROTOCOL) return { state: null };
  try {
    return { state: await hostFor({ host: nodeId }).firewall.status() };
  } catch (err) {
    console.warn(`[firewall] Asking node ${nodeId} for its firewall's state failed:`, err);
    return { state: null };
  }
}
