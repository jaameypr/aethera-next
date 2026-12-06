import "server-only";

import { restoreCopyLocation } from "@/host/paths";
import type { TransferFor } from "@/host/types";
import { backupPlaces, hostFor, isLocalHost, readablePlace, type BackupPlace, type BackupRecordPlaces } from "@/lib/hosts";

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
