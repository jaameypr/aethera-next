import "server-only";

import { restoreCopyLocation } from "@/host/paths";
import type { TransferFor } from "@/host/types";
import { backupPlaces, hostFor, isLocalHost, readablePlace, type BackupPlace, type BackupRecordPlaces } from "@/lib/hosts";
import { HttpError } from "@/lib/api/errors";

export const ONE_COPY_PER_USER =
  "You have a backup being copied for a restore already. Wait until it has been copied, then restore this one.";

declare global {
  var aetheraRestoreCopies: Map<string, symbol> | undefined;
}

/**
 * Holds the one restore copy a user may have under way, whichever hosts and
 * servers it is between: a copy takes a node's panel slots and its disk for
 * a long while. Refused (429) while the user has one. The function returned
 * gives it back (more than once is no harm).
 */
export function holdRestoreCopy(userId: string): () => void {
  const held = (globalThis.aetheraRestoreCopies ??= new Map());
  if (held.has(userId)) throw new HttpError(429, ONE_COPY_PER_USER);
  const token = Symbol(userId);
  held.set(userId, token);
  return () => {
    if (held.get(userId) === token) held.delete(userId);
  };
}

/**
 * An archive is unpacked on the host of the server it is restored into. One
 * that is kept on another host (a node's backup restored into a server on
 * the panel's machine, an imported archive restored into a server on a node)
 * is first copied there, through the panel, as the panel's own work: into a
 * place for restore copies, which the restore removes again when it ends
 * (and the host sweeps, should it not).
 */

const PANEL_WORK: TransferFor = { panelWork: true };

function onHostOf(place: BackupPlace, server: { host?: string | null }): boolean {
  return isLocalHost(server) ? isLocalHost(place) : place.host === server.host;
}

/**
 * Where a restore into `server` reads the backup from: a place on the
 * server's own host if it has one, else the first it can reach (refused with
 * HOST_UNREACHABLE while every one is on a node that is away).
 */
export function restoreSource(backup: BackupRecordPlaces, server: { host?: string | null }): BackupPlace {
  return backupPlaces(backup).find((place) => onHostOf(place, server)) ?? readablePlace(backup);
}

/** Whether the archive at `place` must be copied before it is restored into `server`. */
export function needsCopy(place: BackupPlace, server: { host?: string | null }): boolean {
  return !onHostOf(place, server);
}

/**
 * A stream read in order, piece by piece, as a reader of `read(offset,
 * length)` asks for it (Paperview's upload does): an archive on a node comes
 * as one stream, never read twice or out of order.
 */
export function readInOrder(stream: ReadableStream<Uint8Array>): {
  read(offset: number, length: number): Promise<Uint8Array>;
  cancel(): Promise<void>;
} {
  const reader = stream.getReader();
  let at = 0;
  let held: Uint8Array = new Uint8Array(0);
  return {
    async read(offset, length) {
      if (offset !== at) throw new Error("An archive on a node is read from its start to its end");
      const parts: Uint8Array[] = [];
      let have = 0;
      while (have < length) {
        if (!held.byteLength) {
          const { done, value } = await reader.read();
          if (done) break;
          held = value;
        }
        const take = held.subarray(0, length - have);
        parts.push(take);
        have += take.byteLength;
        held = held.subarray(take.byteLength);
      }
      at += have;
      return Buffer.concat(parts);
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

/**
 * Copies the archive at `from` to the host `to` (none: the panel's machine),
 * saying how much of it is there in percent. Resolves with where the copy is
 * and how to remove it; nothing is left behind when it fails.
 */
export async function copyForRestore(
  from: BackupPlace,
  to: string | null | undefined,
  onPercent?: (percent: number) => void,
): Promise<{ location: string; remove(): Promise<void> }> {
  const source = hostFor(from);
  const target = hostFor({ host: to });
  const location = restoreCopyLocation();
  const opened = await source.backups.open(from.location, PANEL_WORK);

  let copied = 0;
  let shown = -1;
  const counted = opened.stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        copied += chunk.byteLength;
        const percent = opened.size > 0 ? Math.min(100, Math.floor((copied / opened.size) * 100)) : 100;
        if (percent !== shown) {
          shown = percent;
          try {
            onPercent?.(percent);
          } catch {
            // the caller's trouble is not the copy's
          }
        }
        controller.enqueue(chunk);
      },
    }),
  );

  const remove = async () => {
    await target.backups.remove(location).catch((err: unknown) => {
      console.warn(
        `[backups] Could not remove the copy a restore was made from (${location}):`,
        err instanceof Error ? err.message : err,
      );
    });
  };

  try {
    await target.backups.receive(location, counted, { size: opened.size, by: PANEL_WORK });
  } catch (err) {
    await counted.cancel().catch(() => {});
    await remove();
    throw err;
  }
  return { location, remove };
}
