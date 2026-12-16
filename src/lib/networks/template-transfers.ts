import "server-only";

import { HttpError } from "@/lib/api/errors";

/**
 * The large transfers of templates (an upload, a zip unpacked, a file or a
 * zip downloaded, a copy to the other nodes), one at a time per node (#60). CloudNet answers every call
 * of a node on one thread: while it packs a template or takes a large file,
 * its console, its services and its templates wait for it. Two at once would
 * only make that longer. The page says which one runs.
 *
 * The small ones (the list of files, a file in the editor) are not in this
 * line: the runner lets one transfer at a time through to CloudNet anyway,
 * so they go between the files of a zip.
 */

export interface RunningTransfer {
  kind: "upload" | "unpack" | "download" | "pack" | "push";
  /** "<storage>/<prefix>/<name>". */
  template: string;
  /** When it began, in milliseconds. */
  since: number;
}

interface Line {
  now: RunningTransfer;
  waiting: (() => void)[];
}

declare global {
  var aetheraTemplateTransfers: Map<string, Line> | undefined;
}

// The panel is one process; its routes may each have a copy of this module.
function lines(): Map<string, Line> {
  return (globalThis.aetheraTemplateTransfers ??= new Map());
}

/** The large transfer the node has now, if any. */
export function transferOf(nodeId: string): RunningTransfer | null {
  return lines().get(nodeId)?.now ?? null;
}

const busy = () =>
  new HttpError(409, "Another template transfer is under way on this node; try again when it has finished", "TRANSFER_BUSY");

/** Throws what a transfer would be refused with that does not wait. */
export function assertNoTransfer(nodeId: string): void {
  if (lines().has(nodeId)) throw busy();
}

/**
 * `work` as the node's one large transfer. When there is another, it waits
 * for its turn and says so once (`onWait`), or, without `onWait`, is refused.
 */
export async function asTransfer<T>(
  nodeId: string,
  what: Pick<RunningTransfer, "kind" | "template">,
  work: () => Promise<T>,
  onWait?: () => Promise<void>,
): Promise<T> {
  const now = { ...what, since: Date.now() };
  let line = lines().get(nodeId);
  if (!line) {
    lines().set(nodeId, (line = { now, waiting: [] }));
  } else {
    if (!onWait) throw busy();
    const mine = line;
    // In the line first: one that ends while the message is written finds this one.
    const turn = new Promise<void>((resolve) => mine.waiting.push(resolve));
    await onWait().catch(() => {});
    await turn;
    mine.now = { ...now, since: Date.now() };
  }
  try {
    return await work();
  } finally {
    const next = line.waiting.shift();
    if (next) next();
    else lines().delete(nodeId);
  }
}

/** For tests: no node has a transfer. */
export function forgetTemplateTransfers(): void {
  lines().clear();
}
