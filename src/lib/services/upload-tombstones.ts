import "server-only";

import { UPLOAD_IDLE_MS } from "@/host/limits";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { UploadTombstoneModel } from "@/lib/db/models/upload-tombstone";

/**
 * Tombstones of cancelled uploads (of servers, imports of backups, packs, a
 * user's own files, and for a network's services and templates).
 *
 * A cancel and a piece in flight race: the DELETE can arrive first, and the
 * piece then starts the upload again. A cancel leaves a tombstone, so a first
 * piece (offset 0) that comes after it is refused (410 UPLOAD_CANCELLED) and
 * stages nothing; the browser never uses the id of an upload again.
 *
 * They are kept in memory (the answer for the common case, no query) and in
 * the database with a TTL, so that they survive a restart of the panel: a
 * first piece that comes after a restart within the time is refused as well.
 * Bounded: CANCELLED_PER_USER of one user (their oldest is forgotten first,
 * so a user's cancels make only their own forgotten) and CANCELLED_MAX of
 * all users (the oldest of the user with the most). The database keeps the
 * same per-user bound, and past the global one its oldest go.
 */

export type UploadKind = "server" | "import" | "pack" | "user-file" | "service" | "template";

/** How long a first piece of a cancelled upload is refused. */
export const CANCELLED_FOR_MS = UPLOAD_IDLE_MS;
export const CANCELLED_PER_USER = 64;
export const CANCELLED_MAX = 10_000;
export const CANCELLED_TEXT = "This upload was cancelled";
export const CANCELLED_CODE = "UPLOAD_CANCELLED";

const shared = globalThis as typeof globalThis & {
  __aetheraCancelledUploadsByOwner?: Map<string, Map<string, number>>;
};
/** By owner, then "<kind>:<uploadId>": until when a first piece is refused. Oldest first. Only owners with one. */
const cancelled = (shared.__aetheraCancelledUploadsByOwner ??= new Map());

const keyOf = (kind: UploadKind, uploadId: string) => `${kind}:${uploadId}`;

/** The refusal of a first piece of a cancelled upload. */
export function cancelledUpload(): HttpError {
  return new HttpError(410, CANCELLED_TEXT, CANCELLED_CODE);
}

/** Forgets the cancels of `owner` that have ended: the oldest come first. */
function forgetEnded(owner: string, now: number): void {
  const theirs = cancelled.get(owner);
  if (!theirs) return;
  for (const [key, until] of theirs) {
    if (until > now) break;
    theirs.delete(key);
  }
  if (theirs.size === 0) cancelled.delete(owner);
}

function cancelsRemembered(): number {
  let count = 0;
  for (const theirs of cancelled.values()) count += theirs.size;
  return count;
}

function rememberInMemory(owner: string, key: string, now: number): void {
  forgetEnded(owner, now);
  const theirs = cancelled.get(owner) ?? new Map<string, number>();
  cancelled.set(owner, theirs);
  theirs.delete(key);
  while (theirs.size >= CANCELLED_PER_USER) theirs.delete(theirs.keys().next().value!);
  if (cancelsRemembered() >= CANCELLED_MAX) {
    for (const other of [...cancelled.keys()]) forgetEnded(other, now);
    cancelled.set(owner, theirs);
    while (cancelsRemembered() >= CANCELLED_MAX) {
      let most: [string, Map<string, number>] = [owner, theirs];
      for (const other of cancelled) if (other[1].size > most[1].size) most = other;
      const [whose, keys] = most;
      keys.delete(keys.keys().next().value!);
      if (keys.size === 0 && whose !== owner) cancelled.delete(whose);
    }
  }
  theirs.set(key, now + CANCELLED_FOR_MS);
}

/** In the database too, within the same bounds. A failure is logged: the memory still holds it. */
async function rememberInDatabase(owner: string, key: string, now: number): Promise<void> {
  // Without a database (a test of the host alone) the memory is all there is.
  if (!process.env.MONGODB_URI) return;
  try {
    await connectDB();
    await UploadTombstoneModel.updateOne(
      { owner, key },
      { $set: { expiresAt: new Date(now + CANCELLED_FOR_MS) } },
      { upsert: true },
    );
    const theirs = await UploadTombstoneModel.countDocuments({ owner });
    if (theirs > CANCELLED_PER_USER) {
      const extra = await UploadTombstoneModel.find({ owner })
        .sort({ expiresAt: 1 })
        .limit(theirs - CANCELLED_PER_USER)
        .select("_id")
        .lean();
      await UploadTombstoneModel.deleteMany({ _id: { $in: extra.map((doc) => doc._id) } });
    }
    const all = await UploadTombstoneModel.estimatedDocumentCount();
    if (all > CANCELLED_MAX) {
      const oldest = await UploadTombstoneModel.find()
        .sort({ expiresAt: 1 })
        .limit(all - CANCELLED_MAX)
        .select("_id")
        .lean();
      await UploadTombstoneModel.deleteMany({ _id: { $in: oldest.map((doc) => doc._id) } });
    }
  } catch (err) {
    console.warn("[uploads] A cancelled upload could not be written to the database; it is kept in memory only:", err);
  }
}

/** From now on, and for CANCELLED_FOR_MS, a first piece of the user's upload is refused. */
export async function rememberCancel(kind: UploadKind, owner: string, uploadId: string): Promise<void> {
  const now = Date.now();
  const key = keyOf(kind, uploadId);
  rememberInMemory(owner, key, now);
  await rememberInDatabase(owner, key, now);
}

/**
 * Whether the user's upload was cancelled lately. Memory first; a miss asks
 * the database, which still knows it after a restart. Said for a first piece
 * only (one query per upload that starts), never for later pieces.
 */
export async function wasCancelled(kind: UploadKind, owner: string, uploadId: string): Promise<boolean> {
  const key = keyOf(kind, uploadId);
  const until = cancelled.get(owner)?.get(key);
  const now = Date.now();
  if (until !== undefined) {
    if (until > now) return true;
    forgetEnded(owner, now);
  }
  if (!process.env.MONGODB_URI) return false;
  try {
    await connectDB();
    const found = await UploadTombstoneModel.findOne({ owner, key, expiresAt: { $gt: new Date(now) } })
      .select("expiresAt")
      .lean();
    if (!found) return false;
    // Known to memory again, for the rest of its time.
    const theirs = cancelled.get(owner) ?? new Map<string, number>();
    cancelled.set(owner, theirs);
    theirs.set(key, found.expiresAt.getTime());
    return true;
  } catch (err) {
    console.warn("[uploads] The cancelled uploads could not be read from the database:", err);
    return false;
  }
}

/** For tests: forgets the memory (a restart of the panel), not the database. */
export function forgetCancelsInMemory(): void {
  cancelled.clear();
}

/** For tests, whose upload ids come again (a browser's never do): forgets every tombstone, in memory and in the database. */
export async function forgetAllCancels(): Promise<void> {
  cancelled.clear();
  if (process.env.MONGODB_URI) {
    await connectDB();
    await UploadTombstoneModel.deleteMany({});
  }
}
