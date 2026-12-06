import "server-only";

import { isLocalHost } from "@/lib/hosts";
import { nodeViews } from "@/lib/nodes/node.service";

/** The node a backup is on, as the pages show it; none for the panel's machine. */
export interface BackupNodeView {
  name: string;
  /** Whether its archive can be read, restored, downloaded or deleted now. */
  reachable: boolean;
  /** Revoked: its archive stays on that machine, out of the panel's reach. */
  removed: boolean;
}

/** Each backup with the node it is on (`node: null` for the panel's machine). */
export async function withNodes<T extends { host?: string | null }>(
  backups: T[],
): Promise<(T & { node: BackupNodeView | null })[]> {
  const views = await nodeViews(backups.map((b) => b.host));
  return backups.map((b) => {
    if (isLocalHost(b)) return { ...b, node: null };
    const view = views.get(b.host!);
    // A host that is not a node's id is no place the panel can reach.
    const node = view
      ? { name: view.name, reachable: view.reachable, removed: view.removed }
      : { name: b.host!.slice(-6), reachable: false, removed: true };
    return { ...b, node };
  });
}
