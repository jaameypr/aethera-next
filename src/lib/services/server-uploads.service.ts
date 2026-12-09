import "server-only";

import { isHostError } from "@/host/errors";
import { uploadMaxBytes } from "@/host/limits";
import type { OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError, notFound, publicErrorMessage } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel, type IAsyncJob } from "@/lib/db/models/async-job";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { panelStore } from "@/lib/hosts";
import { uploadFileStream } from "@/lib/services/file.service";

/**
 * A server's uploads that arrive in pieces. Each piece is staged on the
 * panel under the user who sends it (see PieceUploads), with the server as
 * its target. Once all of it is there, a finish starts a job ("upload:finish")
 * that hands the whole file to the server's host in one stream.
 */

export type UploadPurpose = "file" | "mod" | "plugin" | "datapack" | "world";

const PURPOSES: readonly string[] = ["file", "mod", "plugin", "datapack", "world"];
/** The purposes whose hand-over there is. */
const AVAILABLE: ReadonlySet<string> = new Set<UploadPurpose>(["file"]);

/** Uploads one user may have open at once. */
export const OPEN_UPLOADS_PER_USER = 3;
/** An upload is open while a piece of it arrived within this time, or while its hand-over runs. */
export const UPLOAD_IDLE_MS = 30 * 60 * 1000;
/** A hand-over writes its progress to its job at most this often. */
const PROGRESS_EVERY_MS = 1000;
/** The longest path a file is put under. */
const PATH_MAX_CHARS = 4096;

/** Ids are lowercase only: case variants of one id would be two names on some file systems. */
const UPLOAD_ID = /^[a-f0-9-]{36}$/;

const NO_SUCH_UPLOAD = "No such upload";
const HANDING_OVER = "Putting the file in place";

/** A refusal that another finish cannot mend: the staged file is removed. */
export class UploadRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadRefused";
  }
}

/**
 * Whether a failed hand-over can never succeed with the same staged file: a
 * name or path the host refuses, a file too large for it. Everything else may
 * pass, and the staged file is kept for another finish: an unreachable host,
 * a refusal (a node's transfer slots are all taken, on the panel's side or on
 * the runner's, and the runner says so only as a refusal), a move under way,
 * anything unknown.
 */
export function isFinal(err: unknown): boolean {
  if (err instanceof UploadRefused) return true;
  if (!isHostError(err)) return false;
  switch (err.code) {
    case "INVALID_NAME":
    case "OUTSIDE_SERVER_DIR":
    case "INVALID_SERVER_REF":
    case "TOO_LARGE":
      return true;
    default:
      return false;
  }
}

export function parsePurpose(value: unknown): UploadPurpose {
  if (typeof value === "string" && PURPOSES.includes(value)) return value as UploadPurpose;
  throw badRequest("Valid X-Upload-Purpose header required");
}

// ---------------------------------------------------------------------------
// Hand-overs under way, and one call per upload at a time
// ---------------------------------------------------------------------------

interface HandOver {
  serverId: string;
  jobId: string;
}

// On globalThis, so that the routes share them even where each has its own
// copy of this module. The panel is one process.
const shared = globalThis as typeof globalThis & {
  __aetheraUploadHandOvers?: Map<string, HandOver>;
  __aetheraUploadTurns?: Map<string, Promise<void>>;
};
/** The hand-overs running now, by "<owner>:<uploadId>". */
const handOvers = (shared.__aetheraUploadHandOvers ??= new Map());
const turns = (shared.__aetheraUploadTurns ??= new Map());

/**
 * Pieces, a cancel and the start of a finish of one upload run one after the
 * other: a finish does not start while a piece is written, and a piece or a
 * cancel that comes after it sees its hand-over.
 */
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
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

/** The hand-overs running and the uploads with a call under way (for tests: 0 when idle). */
export function openHandOvers(): number {
  return handOvers.size + turns.size;
}

const keyOf = (owner: string, uploadId: string) => `${owner}:${uploadId}`;

/** The ids of this user's uploads whose hand-over runs: they count as open. */
function handingOver(owner: string): string[] {
  const prefix = `${owner}:`;
  return [...handOvers.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** The uploads the user may have open. The hand-overs are counted as they are in the owner's turn. */
function openLimits(owner: string): OpenUploadLimits {
  return { maxOpen: OPEN_UPLOADS_PER_USER, idleMs: UPLOAD_IDLE_MS, alsoOpen: () => handingOver(owner) };
}

function beingFinished(): HttpError {
  return new HttpError(409, "This upload is being finished");
}

function checkId(uploadId: string): void {
  if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) throw badRequest("Invalid upload id");
}

function assertAvailable(purpose: string): void {
  if (!AVAILABLE.has(purpose)) throw badRequest("This kind of upload is not available");
}

function isFor(upload: { target: { kind: string; id: string } } | null, serverId: string): boolean {
  return upload !== null && upload.target.kind === "server" && upload.target.id === serverId;
}

/** The user's upload for this server; 404 as for one that is not there otherwise. */
async function uploadOf(serverId: string, owner: string, uploadId: string) {
  const upload = await panelStore().pieceUploads.get(owner, uploadId);
  if (!upload || !isFor(upload, serverId)) throw notFound(NO_SUCH_UPLOAD);
  return upload;
}

// ---------------------------------------------------------------------------
// Pieces, state, cancel
// ---------------------------------------------------------------------------

/** Refuses a piece for an id that names no upload, or of a purpose that is not available: before its body is read. */
export function checkPiece(uploadId: string, purpose: UploadPurpose): void {
  checkId(uploadId);
  assertAvailable(purpose);
}

/** One piece of an upload for the server. Says the size the upload has after it. */
export async function acceptPiece(
  server: IServer,
  userId: string,
  uploadId: string,
  offset: number,
  size: number,
  purpose: UploadPurpose,
  data: Uint8Array,
): Promise<number> {
  checkId(uploadId);
  assertAvailable(purpose);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    // The staging refuses a piece whose target, purpose or size differ from the first piece's.
    return panelStore().pieceUploads.append(
      userId,
      uploadId,
      offset,
      data,
      { target: { kind: "server", id: String(server._id) }, purpose, size },
      { max: uploadMaxBytes(), ...openLimits(userId) },
    );
  });
}

/** How much of the upload has arrived. */
export async function uploadState(serverId: string, userId: string, uploadId: string): Promise<{ size: number }> {
  checkId(uploadId);
  const upload = await uploadOf(serverId, userId, uploadId);
  return { size: upload.arrived };
}

/** Removes the staged upload. Refused while its hand-over runs. */
export async function cancelUpload(serverId: string, userId: string, uploadId: string): Promise<void> {
  checkId(uploadId);
  const key = keyOf(userId, uploadId);
  await inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    const store = panelStore().pieceUploads;
    const upload = await store.get(userId, uploadId);
    // What the user has under this id without a record that can be read is
    // theirs alone: it goes, and the answer is the same as for nothing.
    if (!upload) await store.remove(userId, uploadId);
    if (!isFor(upload, serverId)) throw notFound(NO_SUCH_UPLOAD);
    await store.remove(userId, uploadId);
  });
}

// ---------------------------------------------------------------------------
// Finish
// ---------------------------------------------------------------------------

function pathOf(body: { path?: unknown }): string {
  const { path } = body;
  if (typeof path !== "string" || path.length < 1 || path.length > PATH_MAX_CHARS) {
    throw badRequest(`A path of 1 to ${PATH_MAX_CHARS} characters is required`);
  }
  return path;
}

/**
 * Starts the hand-over of an upload that has arrived whole, as a job, and
 * says the job. A finish while the hand-over runs is given the same job. A
 * hand-over keeps its upload open, so a finish counts against the uploads the
 * user may have open (TooManyUploadsError), in the turn a piece that opens
 * one takes.
 */
export async function finishUpload(
  server: IServer,
  userId: string,
  uploadId: string,
  body: { path?: unknown; filename?: unknown },
): Promise<{ jobId: string }> {
  checkId(uploadId);
  const serverId = String(server._id);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    const running = handOvers.get(key);
    if (running) {
      if (running.serverId !== serverId) throw notFound(NO_SUCH_UPLOAD);
      return { jobId: running.jobId };
    }

    const upload = await uploadOf(serverId, userId, uploadId);
    assertAvailable(upload.purpose);
    if (upload.arrived !== upload.size) throw new HttpError(409, "Not all of the upload has arrived");
    const path = pathOf(body);

    // The check and the hand-over it lets in are one step of the owner's.
    return panelStore().pieceUploads.admit(userId, uploadId, openLimits(userId), async () => {
      await connectDB();
      const job = await AsyncJobModel.create({
        type: "upload:finish",
        status: "running",
        progress: 0,
        message: HANDING_OVER,
        payload: { actorId: userId, serverId, uploadId, purpose: upload.purpose },
      });
      const jobId = job._id.toString();
      handOvers.set(key, { serverId, jobId });
      // Not awaited: the browser follows the job.
      void runHandOver({ key, jobId, serverId, owner: userId, uploadId, size: upload.size, path }).catch((err) =>
        console.error(`[uploads] Hand-over of job ${jobId} ended unexpectedly:`, err),
      );
      return { jobId };
    });
  });
}

interface HandOverRun {
  key: string;
  jobId: string;
  serverId: string;
  owner: string;
  uploadId: string;
  size: number;
  path: string;
}

/** Progress written to the job one write after the other, at most once every PROGRESS_EVERY_MS. */
function jobProgress(jobId: string, size: number) {
  let writes: Promise<unknown> = Promise.resolve();
  let last = Date.now();
  return {
    sent(bytes: number) {
      const now = Date.now();
      if (now - last < PROGRESS_EVERY_MS) return;
      last = now;
      const percent = Math.min(99, Math.floor((bytes * 100) / size));
      writes = writes
        .then(() => AsyncJobModel.updateOne({ _id: jobId, status: "running" }, { progress: percent }))
        .catch(() => {});
    },
    settled: () => writes,
  };
}

/** Removes the staged upload. A failure is only logged: the sweep removes it later. */
async function removeStaged(run: HandOverRun): Promise<void> {
  try {
    await panelStore().pieceUploads.remove(run.owner, run.uploadId);
  } catch (err) {
    console.warn(`[uploads] Could not remove the staged upload of job ${run.jobId}:`, err);
  }
}

/**
 * The job's work: hands the file over, removes the staged upload when it has
 * arrived or can never arrive, and ends the job as done or as an error that
 * says whether another finish may succeed.
 */
async function runHandOver(run: HandOverRun): Promise<void> {
  let progress: ReturnType<typeof jobProgress> | null = null;
  let ending: Pick<IAsyncJob, "status" | "message"> & Partial<Pick<IAsyncJob, "progress" | "result" | "error">>;
  try {
    // All the work is in here, from its first step: whatever fails, the
    // upload is let go and the job ends.
    try {
      progress = jobProgress(run.jobId, run.size);
      await handOverFile(run, progress.sent);
      await removeStaged(run);
      ending = { status: "done", progress: 100, message: "Done", result: { path: run.path } };
    } catch (err) {
      const final = isFinal(err);
      if (final) await removeStaged(run);
      const text = err instanceof UploadRefused ? err.message : publicErrorMessage(err);
      ending = { status: "error", message: text, error: text, result: { canRetry: !final } };
    }
  } finally {
    // Let go before the job says it has ended: a finish after that starts anew.
    handOvers.delete(run.key);
  }
  await progress?.settled();
  await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, ending).catch((err) =>
    console.error(`[uploads] Could not record the end of job ${run.jobId}:`, err),
  );
}

async function handOverFile(run: HandOverRun, sent: (bytes: number) => void): Promise<void> {
  await connectDB();
  if (!(await ServerModel.exists({ _id: run.serverId }))) throw new UploadRefused("Server not found");

  const source = await panelStore().pieceUploads.open(run.owner, run.uploadId);
  const reader = source.getReader();
  let count = 0;
  const counted = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        count += value.byteLength;
        sent(count);
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  try {
    await uploadFileStream(run.serverId, run.path, counted, run.owner);
  } finally {
    // The staged file is closed however the host's call ended, read or not.
    await reader.cancel().catch(() => {});
  }
}
