import "server-only";

import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { restoreCopyLocation } from "@/host/paths";
import type { TransferFor } from "@/host/types";
import { backupPlaces, hostFor, isLocalHost, readablePlace, type BackupPlace, type BackupRecordPlaces } from "@/lib/hosts";
import { HttpError } from "@/lib/api/errors";
import { RestoreCopyModel } from "@/lib/db/models/restore-copy";
import { BackupModel } from "@/lib/db/models/backup";
import { ARCHIVE_CHANGED, ARCHIVE_CHANGED_CODE } from "@/lib/utils/backup-checksum";
import { BACKUP_MOVED, BACKUP_MOVED_CODE, BACKUP_NOT_COMPLETED, BACKUP_NOT_COMPLETED_CODE } from "@/lib/utils/backup-status";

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

/**
 * A restore found the archive it had read from the record of a backup in
 * another place: it asks again, a few times; then this is its refusal (409).
 */
export class RestoreSourceMoved extends HttpError {
  constructor() {
    super(409, BACKUP_MOVED, BACKUP_MOVED_CODE);
  }
}

/**
 * Whether the backup's record still names the place the restore reads from.
 * Asked once the restore holds its server: moving the target's backups back
 * keeps an old copy that a restore reads, but it looks for one that is
 * under way (a claimed server, a job), and a restore that has read the record
 * and holds nothing yet is none. Read after the claim, a record that moved
 * since is seen; one that moves after it keeps its old copy.
 */
export async function stillTheSource(
  backupId: unknown,
  source: BackupPlace,
  server: { host?: string | null },
): Promise<boolean> {
  const now = await BackupModel.findById(backupId).lean<BackupRecordPlaces & { status: string }>();
  if (!now) return false;
  const place = restoreSource(now, server);
  return (place.host ?? "") === (source.host ?? "") && place.location === source.location && now.status === "completed";
}

/**
 * Refuses to restore a backup whose record is not "completed": its archive
 * may be partial (a job that failed, or one still under way), and would
 * write over the server's world. The pages offer no such restore.
 */
export function assertRestorable(backup: { status: string }): void {
  if (backup.status !== "completed") throw new HttpError(409, BACKUP_NOT_COMPLETED, BACKUP_NOT_COMPLETED_CODE);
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

// ---------------------------------------------------------------------------
// The checksum of an archive
//
// A backup's record keeps the SHA-256 of its archive as it was made. A node
// could hand out an altered copy of its own archive: whatever passes through
// the panel (a copy to another host, a download, a share) is hashed on the
// way, and an archive is checked on its host before a restore unpacks it. A
// record of before has no checksum, and nothing is checked for it.
// ---------------------------------------------------------------------------

/** What a copy, a download or a restore of an archive that is not the one that was made fails with. */
export function archiveChanged(): HttpError {
  return new HttpError(409, ARCHIVE_CHANGED, ARCHIVE_CHANGED_CODE);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * An archive's bytes as `stream` gives them, checked against `sha256`, the
 * checksum its record keeps: they are hashed as they pass, and the last
 * piece is held back until the end. When the bytes are not those the archive
 * was made of, the stream ends with ARCHIVE_CHANGED in place of that piece,
 * so whoever takes them (a host, a browser, Paperview) never has the whole of
 * it; `onChanged` hears it first. Without a checksum, the stream as it is.
 */
export function checkedArchive(
  stream: ReadableStream<Uint8Array>,
  sha256: string | null | undefined,
  onChanged?: () => void,
): ReadableStream<Uint8Array> {
  if (!sha256) return stream;
  const hash = createHash("sha256");
  let held: Uint8Array | null = null;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hash.update(chunk);
        if (held) controller.enqueue(held);
        held = chunk;
      },
      flush(controller) {
        if (hash.digest("hex") !== sha256) {
          onChanged?.();
          throw archiveChanged();
        }
        if (held) controller.enqueue(held);
      },
    }),
  );
}

/**
 * `read` of an archive of `size` bytes on this machine, checked against
 * `sha256` as its pieces are read from its start to its end (as Paperview's
 * upload reads them): hashed as they pass, and the piece that ends it is
 * refused with ARCHIVE_CHANGED when the bytes were not those the archive was
 * made of, so whoever takes them never has the whole of it, as with
 * checkedArchive. A piece shorter than asked (the file shrank) is refused too;
 * so is a read out of order, which could not be checked. Without a
 * checksum, `read` as it is.
 */
export function checkedPieces(
  read: (offset: number, length: number) => Promise<Uint8Array>,
  size: number,
  sha256: string | null | undefined,
): (offset: number, length: number) => Promise<Uint8Array> {
  if (!sha256) return read;
  const hash = createHash("sha256");
  let at = 0;
  return async (offset, length) => {
    if (offset !== at) throw new Error("An archive checked as it is read is read from its start to its end");
    const piece = await read(offset, length);
    if (piece.byteLength !== length) throw archiveChanged();
    hash.update(piece);
    at += piece.byteLength;
    if (at >= size && hash.digest("hex") !== sha256) throw archiveChanged();
    return piece;
  };
}

/**
 * Refuses (ARCHIVE_CHANGED) the archive at `place` when its bytes, as its
 * host hashes them, are not those its record's checksum was made of: asked
 * before a restore unpacks it there. Without a checksum, nothing to compare.
 */
export async function assertArchiveUnchanged(place: BackupPlace, sha256: string | null | undefined): Promise<void> {
  if (!sha256) return;
  const sum = await hostFor(place).transfer.checksumArchive(place.location);
  if (sum.sha256 !== sha256) throw archiveChanged();
}

/**
 * The SHA-256 of the archive at `place` as its host hashes it, for a record
 * of an archive that was made without one being said (by the async-backups
 * module, by an import, in the panel's own process). Undefined, and logged,
 * when it cannot be had: the backup is kept without one.
 */
export async function checksumOf(place: BackupPlace): Promise<string | undefined> {
  try {
    return (await hostFor(place).transfer.checksumArchive(place.location)).sha256;
  } catch (err) {
    console.warn(
      `[backups] Could not work out the checksum of the archive ${place.location}; the backup is kept without one:`,
      messageOf(err),
    );
    return undefined;
  }
}

/**
 * Copies the archive at `from` to the host `to` (none: the panel's machine),
 * saying how much of it is there in percent. Resolves with where the copy is
 * and how to remove it; nothing is left behind when it fails. With `sha256`
 * (the checksum the backup's record keeps), the bytes are checked as they
 * pass: a copy of other bytes fails (ARCHIVE_CHANGED) and is not kept.
 *
 * A copy on a node is recorded (RestoreCopy) before it is sent, and the record
 * removed with it: one the panel could not remove (the node was away, or the
 * panel stopped) is listed with what is left on that node (#69).
 */
export async function copyForRestore(
  from: BackupPlace,
  to: string | null | undefined,
  onPercent?: (percent: number) => void,
  sha256?: string | null,
  serverId?: string,
): Promise<{ location: string; remove(): Promise<void> }> {
  const source = hostFor(from);
  const target = hostFor({ host: to });
  const location = restoreCopyLocation();
  const opened = await source.backups.open(from.location, PANEL_WORK);
  let record: { _id: mongoose.Types.ObjectId } | null = null;
  if (to && !isLocalHost({ host: to })) {
    try {
      record = await RestoreCopyModel.create({
        host: to,
        location,
        ...(serverId && mongoose.isValidObjectId(serverId) ? { serverId } : {}),
        size: opened.size,
      });
    } catch (err) {
      await opened.stream.cancel().catch(() => {});
      throw err;
    }
  }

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
    try {
      await target.backups.remove(location);
    } catch (err) {
      console.warn(
        `[backups] Could not remove the copy a restore was made from (${location}):`,
        err instanceof Error ? err.message : err,
      );
      return;
    }
    // Gone: no longer listed with what is left on the node.
    if (record) await RestoreCopyModel.deleteOne({ _id: record._id }).catch(() => {});
  };

  let changed = false;
  const checked = checkedArchive(counted, sha256, () => (changed = true));

  try {
    await target.backups.receive(location, checked, { size: opened.size, by: PANEL_WORK });
  } catch (err) {
    await checked.cancel().catch(() => {});
    await remove();
    // The host that took the bytes says it in words of its own.
    throw changed ? archiveChanged() : err;
  }
  return { location, remove };
}
