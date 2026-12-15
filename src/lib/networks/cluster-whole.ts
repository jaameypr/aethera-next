import type { SeenNode } from "./cluster-cloudnet";

/**
 * Whether a cluster is one, from what each of its nodes says of the others
 * (#63). A line that was cut for long enough leaves both sides running: each
 * counts as the head, both start the services the network needs, and
 * CloudNet never joins them again by itself. Only a restart does, and it is
 * the node that started later that gets it: CloudNet takes the one that
 * started first for the head, whose tasks and groups stay.
 */

/** A member and what its CloudNet said; null: nothing (it is away, or CloudNet does not run). */
export interface Told {
  id: string;
  cloudnetId: string | null;
  seen: SeenNode[] | null;
}

/** When the node's CloudNet started, by its own clock, as CloudNet itself compares it. */
function startOf(told: Told): number {
  return told.seen?.find((one) => one.cloudnetId === told.cloudnetId)?.startedAt ?? Number.MAX_SAFE_INTEGER;
}

const headOf = (told: Told) => told.seen?.find((one) => one.head)?.cloudnetId ?? null;

/** Whether two members are connected: as both say, or as the one says that could be asked. Two that take different nodes for the head are not. */
function connected(a: Told, b: Told): boolean {
  if (a.seen && b.seen && headOf(a) !== headOf(b)) return false;
  const sees = (one: Told, other: Told) => one.seen?.some((node) => node.ready && node.cloudnetId === other.cloudnetId);
  return [sees(a, b), sees(b, a)].filter((said) => said !== undefined).reduce((all, said) => all && said, a.seen !== null || b.seen !== null);
}

/**
 * The members in groups that are connected, each by its ids with the node
 * that started first in front. The first group is the one the others join
 * again: the largest, or of two as large the one that started first. One
 * group: the cluster is whole.
 */
export function groupsOf(members: readonly Told[]): string[][] {
  const groups: Told[][] = [];
  const open = new Set(members);
  for (const member of members) {
    if (!open.delete(member)) continue;
    const group = [member];
    for (const one of group) {
      for (const other of open) {
        if (!connected(one, other)) continue;
        open.delete(other);
        group.push(other);
      }
    }
    groups.push(group.sort((a, b) => startOf(a) - startOf(b)));
  }
  return groups.sort((a, b) => b.length - a.length || startOf(a[0]) - startOf(b[0])).map((group) => group.map((one) => one.id));
}
