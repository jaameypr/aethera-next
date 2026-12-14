import type { NodeRole } from "@/host/protocol/messages";

/** A node's role as its record says it; a record from before roles is a servers node. */
export function roleOf(node: { role?: NodeRole | null } | null | undefined): NodeRole {
  return node?.role ?? "servers";
}

/**
 * A filter for the nodes of `role`. A record from before roles has no role
 * and is a servers node (`$in` with null matches a missing field too). Any
 * other value, a role this panel does not know, matches no filter: a
 * servers path never takes a node whose role it cannot name.
 */
export function roleFilter(role: NodeRole): Record<string, unknown> {
  return role === "servers" ? { role: { $in: ["servers", null] } } : { role };
}
