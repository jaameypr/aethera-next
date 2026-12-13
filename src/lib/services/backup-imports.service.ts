import "server-only";

import mongoose from "mongoose";
import { HostError } from "@/host/errors";
import { uploadMaxBytes } from "@/host/limits";
import { IMPORT_FOLDER } from "@/host/paths";
import type { OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError, ImportLimitError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { SystemSettingsModel, type ISystemSettings } from "@/lib/db/models/system-settings";
import { formatBytes } from "@/lib/formatters";
import { getLocalHost, panelStore } from "@/lib/hosts";
import { importBackupViaWorker } from "@/lib/services/backup-strategy.service";
import { downloadFromPaperview } from "@/lib/services/paperview.service";
import { OPEN_UPLOADS_PER_USER, UPLOAD_IDLE_MS } from "@/lib/services/server-uploads.service";
import { sanitizeBackupFilename } from "@/lib/utils/backup-paths";

/**
 * Backup imports, and the most each user may import in all.
 *
 * An archive comes in as an upload in pieces (kept in the import folder by
 * the panel's store, PanelStore.importUploads) or as a download from a
 * Paperview share, and an import job takes it in as a backup of the user's.
 *
 * What a user has counts against the limit: the backups they imported (by
 * their records' sizes), their uploads in pieces from the first piece until
 * they are removed (by the size each declared, whether it arrived or not,
 * open or idle, being imported or not), and their downloads from the start
 * until their import has ended (by the size the download said, or the room
 * that was left). A declared size is not trusted: an upload is never let
 * grow past it, a download is stopped when it brings more.
 *
 * Whether a new upload or download fits is decided in the user's turn, one
 * after the other, and what it takes is counted before the turn is given
 * on: two at once cannot both be let in on the same room. The limit is
 * checked when an upload starts (each piece at offset 0) and when a download
 * starts: one that was let in is not stopped by a lower limit set while it
 * runs.
 */

const GiB = 1024 * 1024 * 1024;

/** What each user may import in all while no admin has set a limit. */
export const IMPORT_LIMIT_DEFAULT_BYTES = 50 * GiB;
/** The highest limit there is: as many bytes as a number holds exactly (about 8 PiB). */
export const IMPORT_LIMIT_MAX_BYTES = Number.MAX_SAFE_INTEGER;

/** What the record of an import upload says it is for. */
const IMPORT_TARGET = { kind: "import", id: "backups" } as const;
const IMPORT_PURPOSE = "import";

/** Ids are lowercase only: case variants of one id would be two names on some file systems. */
const UPLOAD_ID = /^[a-f0-9-]{36}$/;
const USER_ID = /^[a-f0-9]{24}$/;
/** A Paperview share's address is short; anything longer is not one. */
const URL_MAX_CHARS = 2048;

const UPLOAD_GONE = "Upload not found — chunks may have expired";

// ---------------------------------------------------------------------------
// Turns, imports under way, downloads under way
// ---------------------------------------------------------------------------

/** A download that is being staged or imported, and what it takes of its user's room. */
interface Download {
  owner: string;
  bytes: number;
}

// On globalThis, so that the routes share them even where each has its own
// copy of this module. The panel is one process: a restart ends every
// download and import job, and these with them.
const shared = globalThis as typeof globalThis & {
  __aetheraImportOwnerTurns?: Map<string, Promise<void>>;
  __aetheraImportUploadTurns?: Map<string, Promise<void>>;
  __aetheraImportsRunning?: Map<string, string>;
  __aetheraImportDownloads?: Set<Download>;
};
/** One user's decisions about room, one after the other. */
const ownerTurns = (shared.__aetheraImportOwnerTurns ??= new Map());
/** One upload's pieces, cancel and finish, one after the other. */
const uploadTurns = (shared.__aetheraImportUploadTurns ??= new Map());
/** The uploads whose import job runs, by "<owner>:<uploadId>": their job's id. */
const running = (shared.__aetheraImportsRunning ??= new Map());
const downloads = (shared.__aetheraImportDownloads ??= new Set());

/** Calls with the same key run one after the other; the entry is gone when none is left. */
function inTurn<T>(turns: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
  const run = (turns.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(
    () => {},
    () => {},
  );
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return run;
}

/** Turns taken or waited for, imports running and downloads under way (for tests: 0 when idle). */
export function openImports(): number {
  return ownerTurns.size + uploadTurns.size + running.size + downloads.size;
}

const keyOf = (owner: string, uploadId: string) => `${owner}:${uploadId}`;

function checkId(uploadId: unknown): asserts uploadId is string {
  if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) throw badRequest("Invalid upload id");
}

function userIdOf(owner: unknown): mongoose.Types.ObjectId {
  if (typeof owner !== "string" || !USER_ID.test(owner)) throw badRequest("Not a user");
  return new mongoose.Types.ObjectId(owner);
}

/** The ids of this user's uploads whose import runs: they count as open. */
function importing(owner: string): string[] {
  const prefix = `${owner}:`;
  return [...running.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** As many uploads open as a user may have of a server's (each kind is counted on its own). */
function openLimits(owner: string): OpenUploadLimits {
  return { maxOpen: OPEN_UPLOADS_PER_USER, idleMs: UPLOAD_IDLE_MS, alsoOpen: () => importing(owner) };
}

function beingImported(): HttpError {
  return new HttpError(409, "This upload is being imported");
}

// ---------------------------------------------------------------------------
// The limit
// ---------------------------------------------------------------------------

/** The most each user may import in all, in bytes: the admins' setting, or the default. 0: no imports. */
export async function getImportLimit(): Promise<number> {
  await connectDB();
  const doc = await SystemSettingsModel.findOne({ key: "system" })
    .select("importLimitBytes")
    .lean<Pick<ISystemSettings, "importLimitBytes">>();
  const value = doc?.importLimitBytes;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : IMPORT_LIMIT_DEFAULT_BYTES;
}

/** A limit as it may be set: a whole number of bytes from 0. */
export function parseImportLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > IMPORT_LIMIT_MAX_BYTES) {
    throw badRequest("The import limit is a whole number of bytes from 0");
  }
  return value;
}

/** Sets the most each user may import in all. Imports already under way go on. */
export async function setImportLimit(value: unknown): Promise<number> {
  const limit = parseImportLimit(value);
  await connectDB();
  await SystemSettingsModel.updateOne(
    { key: "system" },
    { $set: { importLimitBytes: limit } },
    { upsert: true, runValidators: true },
  );
  return limit;
}

// ---------------------------------------------------------------------------
// What a user has
// ---------------------------------------------------------------------------

export interface ImportTotal {
  /** Bytes of the backups the user imported. */
  stored: number;
  /** Bytes taken by the user's uploads and downloads that are not imported yet. */
  inProgress: number;
}

export interface ImportUsage extends ImportTotal {
  limit: number;
}

/** Bytes of the backups each of the users imported, by user id. */
async function storedBytes(users: mongoose.Types.ObjectId[]): Promise<Map<string, number>> {
  await connectDB();
  const rows = await BackupModel.aggregate<{ _id: mongoose.Types.ObjectId; bytes: number }>([
    { $match: { strategy: "import", createdBy: { $in: users } } },
    // A size that is not a number, or below 0, counts as nothing.
    { $group: { _id: "$createdBy", bytes: { $sum: { $cond: [{ $gt: ["$size", 0] }, "$size", 0] } } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), typeof row.bytes === "number" ? row.bytes : 0]));
}

/** Bytes the user's uploads and downloads take, but for the upload `except`. */
async function inProgressBytes(owner: string, except?: string): Promise<number> {
  let bytes = 0;
  for (const upload of await panelStore().importUploads.list(owner)) {
    if (upload.uploadId !== except) bytes += upload.size;
  }
  for (const download of downloads) {
    if (download.owner === owner) bytes += download.bytes;
  }
  return bytes;
}

/** What the user has against the limit, and the limit. */
export async function importUsage(owner: string): Promise<ImportUsage> {
  const user = userIdOf(owner);
  const [stored, inProgress, limit] = await Promise.all([
    storedBytes([user]).then((bytes) => bytes.get(owner) ?? 0),
    inProgressBytes(owner),
    getImportLimit(),
  ]);
  return { stored, inProgress, limit };
}

/** What each of the users has against the limit, by user id (for the admins). */
export async function importTotals(owners: string[]): Promise<Record<string, ImportTotal>> {
  const valid = owners.filter((owner) => USER_ID.test(owner));
  const stored = await storedBytes(valid.map((owner) => new mongoose.Types.ObjectId(owner)));
  const totals: Record<string, ImportTotal> = {};
  for (const owner of valid) {
    totals[owner] = { stored: stored.get(owner) ?? 0, inProgress: await inProgressBytes(owner) };
  }
  return totals;
}

/**
 * What the user has against the limit (but for the upload `except`), and
 * the limit. Refuses `bytes` more when the user is at the limit already, or
 * when they would take the user past it.
 */
async function assertRoom(owner: string, bytes: number, except?: string): Promise<{ used: number; limit: number }> {
  const user = userIdOf(owner);
  const [stored, inProgress, limit] = await Promise.all([
    storedBytes([user]).then((all) => all.get(owner) ?? 0),
    inProgressBytes(owner, except),
    getImportLimit(),
  ]);
  const used = stored + inProgress;
  if (used >= limit || bytes > limit - used) throw new ImportLimitError(limit, used);
  return { used, limit };
}

// ---------------------------------------------------------------------------
// An upload in pieces
// ---------------------------------------------------------------------------

/**
 * Refuses the first piece of an upload (offset 0) that would take its user
 * past the limit: before its body is read. Decided again when it is taken.
 */
export async function checkImportPiece(owner: string, uploadId: string, offset: number, size: number): Promise<void> {
  checkId(uploadId);
  if (offset === 0) await assertRoom(owner, size, uploadId);
}

/**
 * One piece of an upload to import. Says the size the upload has after it.
 * A piece at offset 0 starts the upload (or starts it again): the size it
 * declares is taken in the user's turn, if the user's other imports and
 * uploads leave room for it (ImportLimitError). The pieces after it are held
 * to that size by the staging (TOO_LARGE past it, REFUSED for a piece that
 * declares another), and are refused while the upload is imported.
 */
export async function acceptImportPiece(
  owner: string,
  uploadId: string,
  offset: number,
  size: number,
  data: Uint8Array,
): Promise<number> {
  checkId(uploadId);
  const key = keyOf(owner, uploadId);
  return inTurn(uploadTurns, key, async () => {
    if (running.has(key)) throw beingImported();
    const store = panelStore().importUploads;
    const append = () =>
      store.append(
        owner,
        uploadId,
        offset,
        data,
        { target: IMPORT_TARGET, purpose: IMPORT_PURPOSE, size },
        { max: uploadMaxBytes(), ...openLimits(owner) },
      );
    // A piece after the first only goes on with an upload that is there.
    if (offset > 0) return append();
    return inTurn(ownerTurns, owner, async () => {
      await assertRoom(owner, size, uploadId);
      return append();
    });
  });
}

/** Removes the user's upload; what it took is free again. Refused while it is imported. */
export async function cancelImportUpload(owner: string, uploadId: string): Promise<void> {
  checkId(uploadId);
  const key = keyOf(owner, uploadId);
  await inTurn(uploadTurns, key, async () => {
    if (running.has(key)) throw beingImported();
    await panelStore().importUploads.remove(owner, uploadId);
  });
}

/** Once its import has ended, done or failed, the upload goes: its backup counts from now on. */
async function uploadImported(key: string, owner: string, uploadId: string): Promise<void> {
  try {
    await panelStore().importUploads.remove(owner, uploadId);
  } catch (err) {
    console.warn(`[backup-import] Could not remove the upload of an import that ended:`, err);
  } finally {
    running.delete(key);
  }
}

/**
 * Starts the import of an upload that has arrived whole, as a job, and says
 * the job. A finish while it runs is given the same job. The upload keeps
 * what it takes, and is refused any piece, until the job has ended; then it
 * is removed. A finish counts against the uploads the user may have open
 * (TooManyUploadsError), as for a server's upload.
 */
export async function finishImportUpload(
  owner: string,
  uploadId: unknown,
  filename: unknown,
): Promise<{ jobId: string; status: string }> {
  checkId(uploadId);
  // The name becomes part of a path on disk; only a plain file name is kept.
  const name = sanitizeBackupFilename(filename);
  const key = keyOf(owner, uploadId);
  return inTurn(uploadTurns, key, async () => {
    const jobId = running.get(key);
    if (jobId) return { jobId, status: "running" };

    const store = panelStore().importUploads;
    const upload = await store.get(owner, uploadId);
    if (!upload || upload.target.kind !== IMPORT_TARGET.kind) throw badRequest(UPLOAD_GONE);
    if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");

    return store.admit(owner, uploadId, openLimits(owner), async () => {
      running.set(key, "");
      try {
        const job = await importBackupViaWorker(`${IMPORT_FOLDER}/${store.fileName(owner, uploadId)}`, name, owner, {
          ended: () => uploadImported(key, owner, uploadId),
        });
        const id = job._id.toString();
        // Unless the job has ended already.
        if (running.has(key)) running.set(key, id);
        console.log(`[backup-import] Importing an upload of ${formatBytes(upload.size)} as job ${id}`);
        return { jobId: id, status: job.status };
      } catch (err) {
        running.delete(key);
        throw err;
      }
    });
  });
}

// ---------------------------------------------------------------------------
// A download from Paperview
// ---------------------------------------------------------------------------

/**
 * Takes room for a download in the user's turn: the size it said, or all
 * the room that is left (at most what an upload may hold) when it said none.
 */
function reserveDownload(
  owner: string,
  declared: number | undefined,
): Promise<{ download: Download; tooMuch: () => Error }> {
  return inTurn(ownerTurns, owner, async () => {
    const max = uploadMaxBytes();
    const pastMax = () => new HostError("TOO_LARGE", `A download may be at most ${formatBytes(max)}`);
    if (declared !== undefined && declared > max) throw pastMax();
    const { used, limit } = await assertRoom(owner, declared ?? 0);
    const room = limit - used;
    const download: Download = { owner, bytes: declared ?? Math.min(room, max) };
    downloads.add(download);
    // What a download that brings more than it took is told.
    const tooMuch =
      declared !== undefined
        ? () => new HostError("TOO_LARGE", "The download is larger than it said it would be")
        : max < room
          ? pastMax
          : () => new ImportLimitError(limit, used);
    return { download, tooMuch };
  });
}

/** The stream, passed on until it has brought more than `max` bytes; then it fails with `tooMuch()`. */
function heldTo(stream: ReadableStream<Uint8Array>, max: number, tooMuch: () => Error) {
  const reader = stream.getReader();
  let arrived = 0;
  const held = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        arrived += value.byteLength;
        if (arrived > max) {
          await reader.cancel().catch(() => {});
          controller.error(tooMuch());
          return;
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { stream: held, arrived: () => arrived };
}

/**
 * Imports the archive of a Paperview share, as a job, and says the job. A
 * user at the limit is refused before Paperview is asked. The download takes
 * the size it says (refused if that would take the user past the limit), or
 * else all the room that is left, and is stopped as soon as it brings more.
 * What it takes is held until its import has ended.
 */
export async function importFromUrl(owner: string, url: unknown): Promise<{ jobId: string; status: string }> {
  if (typeof url !== "string" || url.length < 1 || url.length > URL_MAX_CHARS) {
    throw badRequest("Provide 'url' or 'uploadId'");
  }
  await assertRoom(owner, 0);

  const source = await downloadFromPaperview(url);
  let reserved: Awaited<ReturnType<typeof reserveDownload>>;
  try {
    reserved = await reserveDownload(owner, source.size);
  } catch (err) {
    await source.body.cancel().catch(() => {});
    throw err;
  }

  const { download, tooMuch } = reserved;
  let handedOver = false;
  try {
    const held = heldTo(source.body, download.bytes, tooMuch);
    const { staged } = await getLocalHost().backups.stageStream(held.stream);
    // From here on it takes what it brought.
    download.bytes = held.arrived();
    let job;
    try {
      job = await importBackupViaWorker(staged, sanitizeBackupFilename(source.filename), owner, {
        ended: () => {
          downloads.delete(download);
        },
      });
    } catch (err) {
      await getLocalHost()
        .backups.remove(staged)
        .catch(() => {});
      throw err;
    }
    handedOver = true;
    console.log(`[backup-import] Importing a download of ${formatBytes(download.bytes)} as job ${job._id}`);
    return { jobId: job._id.toString(), status: job.status };
  } finally {
    if (!handedOver) downloads.delete(download);
  }
}
