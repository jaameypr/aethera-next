import "server-only";

import { isHostError } from "@/host/errors";
import { uploadMaxBytes } from "@/host/limits";
import type { OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError, notFound, publicErrorMessage } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel, type IAsyncJob } from "@/lib/db/models/async-job";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { panelStore } from "@/lib/hosts";
import {
  addonKindFits,
  addonTooLarge,
  NOT_STOPPED_TEXT,
  ServerNotStoppedError,
  uploadAddonBytes,
  type AddonEntry,
} from "@/lib/services/addon.service";
import { uploadFileStream } from "@/lib/services/file.service";
import { assertNotMoving } from "@/lib/services/server-move-gate";
import { checkAddonUpload } from "@/host/guard";
import { ADDON_MAX_BYTES } from "@/host/limits";
import type { AddonKind } from "@/host/types";

/**
 * A server's uploads that arrive in pieces. Each piece is staged on the
 * panel under the user who sends it (see PieceUploads), with the server as
 * its target. Once all of it is there, a finish starts a job ("upload:finish")
 * that hands the whole file to the server's host in one stream.
 */

export type UploadPurpose = "file" | "mod" | "plugin" | "datapack" | "world";

const PURPOSES: readonly string[] = ["file", "mod", "plugin", "datapack", "world"];
/** The purposes whose hand-over there is. */
const AVAILABLE: ReadonlySet<string> = new Set<UploadPurpose>(["file", "mod", "plugin", "datapack"]);
/** The add-on folder each add-on purpose puts its file in. */
const ADDON_KIND: Partial<Record<UploadPurpose, AddonKind>> = { mod: "mods", plugin: "plugins", datapack: "datapacks" };
/** The longest file name an add-on has. */
const FILENAME_MAX_BYTES = 255;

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

/**
 * A refusal that another finish cannot mend: the staged file is removed. The
 * code, where there is one, lets the browser say it in the user's language.
 */
export class UploadRefused extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "UploadRefused";
  }
}

const NOT_STOPPED = "SERVER_NOT_STOPPED";
const TOO_LARGE_CODE = "ADDON_TOO_LARGE";

/** Add-on hand-overs that hold a file whole in memory, at once: the panel's memory is small. */
export const ADDON_HANDOVERS_AT_ONCE = 1;
const WAITING_FOR_ADDON = "Waiting for another add-on to be put in place";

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
  __aetheraAddonGate?: { running: number; waiting: Array<() => void> };
};
/** The hand-overs running now, by "<owner>:<uploadId>". */
const handOvers = (shared.__aetheraUploadHandOvers ??= new Map());
const turns = (shared.__aetheraUploadTurns ??= new Map());
/** The add-on hand-overs that hold a file in memory now, and those waiting for their turn. */
const addonGate = (shared.__aetheraAddonGate ??= { running: 0, waiting: [] });

/**
 * Waits until fewer than ADDON_HANDOVERS_AT_ONCE add-ons are held in memory,
 * and says the release, to be called once. `onWait` is called when there is
 * a wait.
 */
export async function takeAddonGate(onWait: () => Promise<void>): Promise<() => void> {
  const release = () => {
    const next = addonGate.waiting.shift();
    // The place goes to the next one directly.
    if (next) next();
    else addonGate.running--;
  };
  if (addonGate.running < ADDON_HANDOVERS_AT_ONCE) {
    addonGate.running++;
    return release;
  }
  // In the queue first: a release while the message is written must find this waiter.
  const turn = new Promise<void>((resolve) => addonGate.waiting.push(resolve));
  try {
    await onWait();
  } catch {
    // The message only tells the user; the turn is taken all the same.
  }
  await turn;
  return release;
}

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

/** An add-on the server's loader does not take, or one above the limit, is refused. */
function checkAddon(
  server: Pick<IServer, "modLoader" | "serverType" | "status">,
  purpose: UploadPurpose,
  size: number,
  offset: number,
): void {
  const kind = ADDON_KIND[purpose];
  if (!kind) return;
  const unfit = addonKindFits(server, kind);
  if (unfit) throw badRequest(unfit);
  if (size > ADDON_MAX_BYTES) throw addonTooLarge();
  // Not after a hundred MB have been sent: a server that runs is told at the start.
  if (offset === 0 && server.status !== "stopped") throw new HttpError(400, NOT_STOPPED_TEXT, NOT_STOPPED);
}

/**
 * Refuses a piece for an id that names no upload, of a purpose that is not
 * available, or of an add-on the server cannot take: before its body is read.
 */
export function checkPiece(
  server: IServer,
  uploadId: string,
  purpose: UploadPurpose,
  size: number,
  offset: number,
): void {
  checkId(uploadId);
  assertAvailable(purpose);
  checkAddon(server, purpose, size, offset);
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
  checkPiece(server, uploadId, purpose, size, offset);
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

/** Where the upload goes: a path for a file, a folder and a file name for an add-on (the host checks the name). */
function targetOf(purpose: string, body: { path?: unknown; filename?: unknown }): HandOverTarget {
  const kind = ADDON_KIND[purpose as UploadPurpose];
  if (!kind) return { path: pathOf(body) };
  const { filename } = body;
  if (typeof filename !== "string" || filename.length < 1 || Buffer.byteLength(filename, "utf8") > FILENAME_MAX_BYTES) {
    throw badRequest(`A file name of 1 to ${FILENAME_MAX_BYTES} bytes is required`);
  }
  // The hosts' own rule: a node's refusal would come back as one a finish might mend.
  checkAddonUpload(kind, filename);
  return { kind, filename };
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
    const target = targetOf(upload.purpose, body);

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
      void runHandOver({ key, jobId, serverId, owner: userId, uploadId, size: upload.size, target }).catch((err) =>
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
  target: HandOverTarget;
}

type HandOverTarget = { path: string } | { kind: AddonKind; filename: string };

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
      const result = await handOver(run, progress.sent);
      await removeStaged(run);
      ending = { status: "done", progress: 100, message: "Done", result };
    } catch (err) {
      const final = isFinal(err);
      if (final) await removeStaged(run);
      const text = err instanceof UploadRefused ? err.message : publicErrorMessage(err);
      const code = err instanceof UploadRefused ? err.code : undefined;
      ending = { status: "error", message: text, error: text, result: { canRetry: !final, ...(code ? { code } : {}) } };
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

/** The job's result: where a file is, or the add-on that was put in place. */
async function handOver(run: HandOverRun, sent: (bytes: number) => void): Promise<{ path: string } | { addon: AddonEntry }> {
  await connectDB();
  const server = await ServerModel.findById(run.serverId);
  if (!server) throw new UploadRefused("Server not found");
  const { target } = run;
  if ("path" in target) {
    await handOverFile(run, target.path, sent);
    return { path: target.path };
  }
  return { addon: await handOverAddon(run, server, target, sent) };
}

/** The server must not be moving (may pass) and must be stopped and take this kind (never mended). */
function checkAddonServer(server: IServer, kind: AddonKind): void {
  assertNotMoving(server);
  if (server.status !== "stopped") throw new UploadRefused(NOT_STOPPED_TEXT, NOT_STOPPED);
  // The loader may have changed since the pieces were sent.
  const unfit = addonKindFits(server, kind);
  if (unfit) throw new UploadRefused(unfit);
}

/**
 * Puts an add-on in place: the server must be stopped (a refusal no finish
 * mends) and not moving (one that may pass). The file, at most ADDON_MAX_BYTES
 * (checked before it is read), is held whole for the host's call.
 */
async function handOverAddon(
  run: HandOverRun,
  server: IServer,
  target: { kind: AddonKind; filename: string },
  sent: (bytes: number) => void,
): Promise<AddonEntry> {
  checkAddonServer(server, target.kind);
  if (run.size > ADDON_MAX_BYTES) throw new UploadRefused(addonTooLarge().message, TOO_LARGE_CODE);

  // One file is held whole at a time; the job waits for its turn.
  const release = await takeAddonGate(async () => {
    await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, { message: WAITING_FOR_ADDON }).catch(() => {});
  });
  try {
    await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, { message: HANDING_OVER }).catch(() => {});
    // The wait may have changed the server: look again before reading the file.
    const now = await ServerModel.findById(run.serverId);
    if (!now) throw new UploadRefused("Server not found");
    checkAddonServer(now, target.kind);
    const data = await readStaged(run, sent);
    try {
      return await uploadAddonBytes(run.serverId, target.kind, target.filename, data, run.owner);
    } catch (err) {
      // The server was started while this waited: as final as when it was seen at the start.
      if (err instanceof ServerNotStoppedError) throw new UploadRefused(NOT_STOPPED_TEXT, NOT_STOPPED);
      throw err;
    }
  } finally {
    release();
  }
}

/** The staged upload, all of it, in one buffer of its declared size. */
async function readStaged(run: HandOverRun, sent: (bytes: number) => void): Promise<Uint8Array> {
  const reader = (await panelStore().pieceUploads.open(run.owner, run.uploadId)).getReader();
  const data = new Uint8Array(run.size);
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.byteLength > data.byteLength) throw new UploadRefused("The staged upload is larger than it said");
      data.set(value, at);
      at += value.byteLength;
      sent(at);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (at !== data.byteLength) throw new Error("The staged upload is shorter than it said");
  return data;
}

async function handOverFile(run: HandOverRun, path: string, sent: (bytes: number) => void): Promise<void> {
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
    await uploadFileStream(run.serverId, path, counted, run.owner);
  } finally {
    // The staged file is closed however the host's call ended, read or not.
    await reader.cancel().catch(() => {});
  }
}
