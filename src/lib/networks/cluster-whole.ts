import type { SeenNode } from "./cluster-cloudnet";
import { isMember, type ClusterNode } from "./cluster-nodes";
import type { NetworkLink } from "./state-types";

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

/** How far behind a node's last word another one's copy of it may be: they come every second, to one node after the other. */
const LAST_WORD_MS = 1_500;

/**
 * The same, with those that have each other though they went silent. When a
 * node is cut off without a word, CloudNet soon waits for it on each of the
 * others, and has no word for anyone meanwhile: until the kernel gives that
 * connection up, none of them hears anything new. But they have what the
 * others said last, up to its end, and the one that is cut off has not.
 */
export function caughtUp(told: readonly Told[]): Told[] {
  const own = new Map(told.flatMap(({ seen }) => (seen ?? []).flatMap((one) => (one.self ? [[one.cloudnetId, one.snapshotAt] as const] : []))));
  const hasAll = ({ cloudnetId, snapshotAt }: SeenNode) => {
    const last = own.get(cloudnetId) ?? null;
    return last !== null && snapshotAt !== null && last - snapshotAt <= LAST_WORD_MS;
  };
  return told.map((by) => ({ ...by, seen: by.seen && by.seen.map((one) => (one.silent && hasAll(one) ? { ...one, ready: true, silent: false } : one)) }));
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

/**
 * Whose word counts for the whole cluster, of those that said something: a
 * node of the first group, `asked` itself if it is in it. null: nobody said
 * anything.
 */
export function speakerOf(told: readonly Told[], asked: string): string | null {
  const said = new Set(told.flatMap((one) => (one.seen ? [one.id] : [])));
  const [main] = groupsOf(told).map((group) => group.filter((id) => said.has(id))).filter((group) => group.length > 0);
  return main ? (main.includes(asked) ? asked : main[0]) : null;
}

/**
 * Every two nodes of the cluster, and whether they are connected. Where
 * neither of two said so itself, they are if one that did hears from both.
 */
export function linksOf(nodes: readonly Pick<ClusterNode, "id" | "state" | "cluster">[], told: readonly Told[]): NetworkLink[] {
  const inIt = nodes.filter((node) => node.state === "active" && node.cluster !== null);
  const known = new Map(told.map((one) => [one.id, one]));
  const groups = groupsOf(told);
  const state = (a: string, b: string): NetworkLink["state"] => {
    const [one, other] = [known.get(a), known.get(b)];
    if (!told.some((each) => each.seen)) return "unknown";
    if (!one || !other) return "apart";
    if (one.seen || other.seen) return connected(one, other) ? "connected" : "apart";
    return groups.some((group) => group.includes(a) && group.includes(b)) ? "connected" : "apart";
  };
  const members = inIt.some((node) => isMember(node));
  return inIt.flatMap((a, i) =>
    inIt.slice(i + 1).flatMap((b): NetworkLink[] => {
      if (isMember(a) && isMember(b)) return [{ nodes: [a.id, b.id], state: state(a.id, b.id) }];
      // Two on their way in are going to the cluster, not to each other, once there is one.
      return members && !isMember(a) && !isMember(b) ? [] : [{ nodes: [a.id, b.id], state: "joining" }];
    }),
  );
}
