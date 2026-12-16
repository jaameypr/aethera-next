import "server-only";

import { randomUUID } from "node:crypto";
import path from "node:path";
import { HostError } from "@/host/errors";
import { STAGED_MAX_AGE_MS, uploadMaxBytes } from "@/host/limits";
import { assertPlainName } from "@/host/paths";
import { sizeText } from "@/host/rules/sizes";
import type { OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError, notFound } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { UserFileModel, type IUserFile } from "@/lib/db/models/user-file";
import { localUploadPath, panelStore, uploadName } from "@/lib/hosts";
import { checkId, inTurn, keyOf, OPEN_UPLOADS_PER_USER, UPLOAD_IDLE_MS } from "@/lib/services/server-uploads.service";
import { cancelledUpload, rememberCancel, wasCancelled } from "@/lib/services/upload-tombstones";

/**
 * The files of a user's personal directory, uploaded in pieces. They arrive
 * in the panel's store (PanelStore.userUploads) as any upload in pieces does,
 * in the folder the files are kept in: one that is whole is put in place by
 * its finish at once, without a copy and so without a job.
 *
 * What a user has in the directory, and has under way, is limited together
 * (userFilesLimit). A file is the user's for FILE_LIFETIME_MS: then the
 * database removes its record, and the sweep here its bytes.
 */

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** How long a file stays in the directory. */
export const FILE_LIFETIME_MS = 48 * 60 * 60 * 1000;
/** A file whose bytes are older than its lifetime by this much is swept. */
const SWEEP_MARGIN_MS = 60 * 60 * 1000;

/** The most a user's files may take together, when AETHERA_USER_FILES_MAX_BYTES does not say otherwise. */
export const USER_FILES_MAX_BYTES_DEFAULT = 10 * GIB;
/** What a file counts at least: a user has at most some thousand of them, not millions of empty ones. */
export const USER_FILE_MIN_BYTES = MIB;

const TARGET = { kind: "user-file", id: "directory" } as const;
const PURPOSE = "user-file";
const IDENTIFIER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IDENTIFIER_MAX_CHARS = 128;
const FILENAME_MAX_BYTES = 255;
const MEDIA_TYPE = /^[\w.+-]{1,127}\/[\w.+-]{1,127}$/;

/** The most a user's files may take together: AETHERA_USER_FILES_MAX_BYTES, or 10 GiB. */
export function userFilesLimit(): number {
  const value = Number(process.env.AETHERA_USER_FILES_MAX_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : USER_FILES_MAX_BYTES_DEFAULT;
}

const counted = (bytes: number) => Math.max(bytes, USER_FILE_MIN_BYTES);
/** One user's decisions about room, one after the other. */
const ownerTurn = (owner: string) => `user-files:${owner}`;
const openLimits: OpenUploadLimits = { maxOpen: OPEN_UPLOADS_PER_USER, idleMs: UPLOAD_IDLE_MS, alsoOpen: () => [] };

// ---------------------------------------------------------------------------
// What a user has
// ---------------------------------------------------------------------------

export interface UserFilesUsage {
  /** Bytes the user's files and uploads under way take. */
  used: number;
  /** The most they may take together. */
  limit: number;
  /** The most one file may have. */
  fileMax: number;
}

async function usedBytes(owner: string, except?: string): Promise<number> {
  await connectDB();
  const files = await UserFileModel.find({ userId: owner }).select("sizeBytes").lean<Pick<IUserFile, "sizeBytes">[]>();
  let bytes = files.reduce((sum, file) => sum + counted(file.sizeBytes), 0);
  for (const upload of await panelStore().userUploads.list(owner)) {
    if (upload.uploadId !== except) bytes += counted(upload.size);
  }
  return bytes;
}

/** What the user's directory takes, and what it may. */
export async function userFilesUsage(owner: string): Promise<UserFilesUsage> {
  return { used: await usedBytes(owner), limit: userFilesLimit(), fileMax: uploadMaxBytes() };
}

/** Refuses a file of `size` bytes that would take the user past their limit. `except`: the upload it is. */
async function assertWithinLimit(owner: string, size: number, except?: string): Promise<void> {
  const limit = userFilesLimit();
  const used = await usedBytes(owner, except);
  if (counted(size) > limit - used) {
    throw new HttpError(
      413,
      `Your files may take ${sizeText(limit)} together, and ${sizeText(used)} are taken: delete files you no longer need`,
      "USER_FILES_LIMIT",
    );
  }
}

// ---------------------------------------------------------------------------
// What a file is called
// ---------------------------------------------------------------------------

function identifierOf(value: unknown): string {
  const identifier = typeof value === "string" ? value.trim() : "";
  if (!IDENTIFIER.test(identifier) || identifier.length > IDENTIFIER_MAX_CHARS) {
    throw badRequest(`identifier must be lowercase alphanumeric with hyphens, at most ${IDENTIFIER_MAX_CHARS} characters`);
  }
  return identifier;
}

/** The sender's name for the file: what a download is called, never a name on the disk. */
function filenameOf(value: unknown): string {
  const name = assertPlainName(value as string);
  if (Buffer.byteLength(name) > FILENAME_MAX_BYTES) throw new HostError("INVALID_NAME", "The file name is too long");
  return name;
}

function identifierTaken(identifier: string): HttpError {
  return new HttpError(409, `The identifier "${identifier}" is already used by another upload`, "IDENTIFIER_TAKEN");
}

/** The record of the file an upload became, once it is finished. */
async function finishedAs(owner: string, uploadId: string): Promise<IUserFile | null> {
  await connectDB();
  return UserFileModel.findOne({ userId: owner, uploadId }).lean<IUserFile>();
}

// ---------------------------------------------------------------------------
// Before, pieces, cancel
// ---------------------------------------------------------------------------

/**
 * Refuses a file that could not be taken before anything of it is sent: a
 * name it may not have, an identifier that is taken, a size over the limits
 * or over what the disk has room for. It reserves nothing: the first piece
 * and the finish decide again.
 */
export async function checkUserFile(
  owner: string,
  file: { filename?: unknown; identifier?: unknown; size?: unknown },
): Promise<void> {
  const identifier = identifierOf(file.identifier);
  filenameOf(file.filename);
  const { size } = file;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw badRequest("Valid size required");
  const max = uploadMaxBytes();
  if (size > max) throw new HostError("TOO_LARGE", `A file may be at most ${sizeText(max)}`, { limit: max });
  await connectDB();
  if (await UserFileModel.exists({ identifier })) throw identifierTaken(identifier);
  await assertWithinLimit(owner, size);
  await panelStore().userUploads.assertFits(owner, size);
}

/** Refuses a first piece that would take the user past their limit: before its body is read. */
export async function checkUserFilePiece(owner: string, uploadId: string, offset: number, size: number): Promise<void> {
  checkId(uploadId);
  if (offset === 0) await assertWithinLimit(owner, size, uploadId);
}

/** One piece of a file. Says the size the upload has after it. The first declares the size, which is taken then. */
export async function acceptUserFilePiece(
  owner: string,
  uploadId: string,
  offset: number,
  size: number,
  data: Uint8Array,
): Promise<number> {
  checkId(uploadId);
  return inTurn(keyOf(owner, uploadId), async () => {
    if (offset === 0 && (await wasCancelled("user-file", owner, uploadId))) throw cancelledUpload();
    const append = () =>
      panelStore().userUploads.append(
        owner,
        uploadId,
        offset,
        data,
        { target: TARGET, purpose: PURPOSE, size },
        { max: uploadMaxBytes(), ...openLimits },
      );
    if (offset > 0) return append();
    // One that is a file already is none any more: what came under its id
    // would not be counted, the file's record says its size.
    if (await finishedAs(owner, uploadId)) throw new HttpError(409, "This upload is finished", "UPLOAD_FINISHED");
    return inTurn(ownerTurn(owner), async () => {
      await assertWithinLimit(owner, size, uploadId);
      return append();
    });
  });
}

/**
 * Lets go of an upload that is not finished, also of one nothing has arrived
 * of yet; and of a record whose file never got in place (a panel that ended
 * in its finish). A file that is in place stays: it is deleted as a file.
 */
export async function cancelUserFileUpload(owner: string, uploadId: string): Promise<void> {
  checkId(uploadId);
  await inTurn(keyOf(owner, uploadId), async () => {
    await rememberCancel("user-file", owner, uploadId);
    await panelStore().userUploads.remove(owner, uploadId);
    const file = await finishedAs(owner, uploadId);
    if (file && !(await panelStore().uploads.has(uploadName(file)))) await UserFileModel.deleteOne({ _id: file._id });
  });
}

// ---------------------------------------------------------------------------
// The finish
// ---------------------------------------------------------------------------

/**
 * Puts an upload that has arrived whole into the user's directory, and says
 * its record. A finish asked for again (its answer was lost) says the same
 * one. Refused for an identifier that is taken, the upload stays as it is.
 */
export async function finishUserFile(
  owner: string,
  body: { uploadId?: unknown; filename?: unknown; identifier?: unknown; type?: unknown },
): Promise<IUserFile> {
  const uploadId = body.uploadId as string;
  checkId(uploadId);
  const identifier = identifierOf(body.identifier);
  const originalFilename = filenameOf(body.filename);
  const mimeType = typeof body.type === "string" && MEDIA_TYPE.test(body.type) ? body.type : "application/octet-stream";

  return inTurn(keyOf(owner, uploadId), () =>
    inTurn(ownerTurn(owner), async () => {
      const { uploads, userUploads } = panelStore();
      const before = await finishedAs(owner, uploadId);
      const upload = await userUploads.get(owner, uploadId);
      if (before) {
        const name = uploadName(before);
        let there = await uploads.has(name);
        // A panel that ended between the record and the file: the file is put
        // in place now, if what arrived is the one of the record.
        if (!there && upload && upload.arrived === upload.size && upload.size === before.sizeBytes) {
          there = await uploads.take(owner, uploadId, name);
        }
        await userUploads.remove(owner, uploadId);
        if (there) return before;
        await UserFileModel.deleteOne({ _id: before._id });
        throw notFound("No such upload");
      }

      if (!upload) throw notFound("No such upload");
      if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");

      // The file has a name the panel makes: two users' files never meet. The
      // record comes first: the identifier is taken with it, or the upload
      // stays whole.
      const name = `upload-${randomUUID()}`;
      let doc: IUserFile;
      try {
        const made = await UserFileModel.create({
          identifier,
          originalFilename,
          storagePath: localUploadPath(name),
          mimeType,
          sizeBytes: upload.size,
          userId: owner,
          uploadId,
          expiresAt: new Date(Date.now() + FILE_LIFETIME_MS),
        });
        doc = made.toObject() as IUserFile;
      } catch (err) {
        if ((err as { code?: number }).code === 11000) throw identifierTaken(identifier);
        throw err;
      }
      try {
        if (!(await uploads.take(owner, uploadId, name))) throw notFound("No such upload");
      } catch (err) {
        await UserFileModel.deleteOne({ _id: doc._id });
        throw err;
      }
      await userUploads
        .remove(owner, uploadId)
        .catch((err) => console.warn("[user-files] Could not remove the record of an upload that is finished:", err));
      return doc;
    }),
  );
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/**
 * Removes uploads that were never finished, and the files of the directory
 * whose time is over: the database removes only their records. A file goes
 * once its bytes are older than a file may be and no record that still holds
 * names it. Says how many files went.
 */
export async function sweepUserFiles(): Promise<number> {
  const { uploads, userUploads } = panelStore();
  let removed = await userUploads.sweepStaged(STAGED_MAX_AGE_MS);
  const old = await uploads.olderThan(FILE_LIFETIME_MS + SWEEP_MARGIN_MS);
  if (old.length === 0) return removed;
  await connectDB();
  const held = await UserFileModel.find({ expiresAt: { $gt: new Date() } })
    .select("storagePath")
    .lean<Pick<IUserFile, "storagePath">[]>();
  const names = new Set(held.map((file) => path.basename(file.storagePath)));
  for (const name of old) {
    if (names.has(name)) continue;
    await uploads.remove(name);
    removed++;
  }
  return removed;
}
