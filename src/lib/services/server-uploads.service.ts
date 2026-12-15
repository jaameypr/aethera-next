import "server-only";

import { isHostError, JobInputError } from "@/host/errors";
import { FILE_TREE_MAX_ENTRIES, receiveMargin, UPLOAD_IDLE_MS, uploadMaxBytes } from "@/host/limits";
import { restoreCopyLocation } from "@/host/paths";
import { ADDON_STREAM_PROTOCOL } from "@/host/protocol/messages";
import type { BackupJobResult, BackupProgress, FileNode, OpenUploadLimits } from "@/host/types";
import { badRequest, HttpError, notFound, publicError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { AsyncJobModel, type IAsyncJob } from "@/lib/db/models/async-job";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { getLocalHost, hostFor, isLocalHost, panelStore, serverRef } from "@/lib/hosts";
import { runnerFactsOf } from "@/lib/nodes/runner-support";
import { assertHostReachable } from "@/lib/nodes/server-guards";
import {
  addonKindFits,
  addonTooLarge,
  NOT_STOPPED_TEXT,
  ServerNotStoppedError,
  uploadAddonStream,
  type AddonEntry,
} from "@/lib/services/addon.service";
import { restoreArchiveViaWorker } from "@/lib/services/backup-strategy.service";
import { uploadFileStream } from "@/lib/services/file.service";
import { assertNotMoving } from "@/lib/services/server-move-gate";
import { checkAddonUpload } from "@/host/guard";
import { ADDON_MAX_BYTES } from "@/host/limits";
import type { AddonKind } from "@/host/types";
import { onSameDisk } from "@/lib/utils/same-disk";

/**
 * A server's uploads that arrive in pieces. Each piece is staged on the
 * panel under the user who sends it (see PieceUploads), with the server as
 * its target. Once all of it is there, a finish starts a job ("upload:finish")
 * that hands the whole file to the server's host in one stream. A world zip
 * is converted on the panel's machine instead, and restored into the server
 * as its world by a restore job of its own.
 */

export type UploadPurpose = "file" | "mod" | "plugin" | "datapack" | "world";

const PURPOSES: readonly string[] = ["file", "mod", "plugin", "datapack", "world"];
/** The add-on folder each add-on purpose puts its file in. */
const ADDON_KIND: Partial<Record<UploadPurpose, AddonKind>> = { mod: "mods", plugin: "plugins", datapack: "datapacks" };
/** The longest file name an add-on has. */
const FILENAME_MAX_BYTES = 255;

/** Uploads one user may have open at once. */
export const OPEN_UPLOADS_PER_USER = 3;
/** An upload is open while a piece of it arrived within this time, or while its hand-over runs. */
export { UPLOAD_IDLE_MS };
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
 * code, where there is one, lets the browser say it in the user's language,
 * with the limit in bytes it names (ZIP_TOO_LARGE).
 */
export class UploadRefused extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly limit?: number,
  ) {
    super(message);
    this.name = "UploadRefused";
  }
}

/**
 * A refusal that another finish may mend, once what it says has changed: the
 * staged file is kept. The code lets the browser say it in the user's language.
 */
export class UploadRefusedForNow extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "UploadRefusedForNow";
  }
}

const NOT_STOPPED = "SERVER_NOT_STOPPED";
const TOO_LARGE_CODE = "ADDON_TOO_LARGE";

export const HAS_WORLD_TEXT = "The server already has a world; a world is only put into a server that has none";
const HAS_WORLD = "SERVER_HAS_WORLD";
export const WORLD_UNKNOWN_TEXT = "The server's folder holds too many entries to tell whether it has a world";
const WORLD_UNKNOWN = "WORLD_UNKNOWN";
/** The folders a server's world is in. */
const WORLD_FOLDERS: readonly string[] = ["world", "world_nether", "world_the_end"];
/** How much of a world's job its conversion is: the rest is the restore's start. */
const CONVERSION_PERCENT = 90;
export const NO_ROOM_TEXT = "Not enough free space on the server's disk for this world";
const NO_ROOM = "NO_ROOM";
const ROOM_UNKNOWN_TEXT = "The free space on the server's disk could not be told; try again later";
const ROOM_UNKNOWN = "ROOM_UNKNOWN";
/** A server deleted while its upload waited: no finish mends that. */
const serverGone = () => new UploadRefused("Server not found", "SERVER_NOT_FOUND");
/** A file name an add-on may not have (the hosts refuse it as ADDON_NAME too). */
const ADDON_NAME = "ADDON_NAME";

/** The code of a refusal for an add-on of a kind the server's loader does not take. */
function unfitCode(kind: AddonKind): string {
  return kind === "mods" ? "MODS_UNSUPPORTED" : "PLUGINS_UNSUPPORTED";
}

/**
 * Add-on hand-overs at once on one server. An add-on goes to the host as a
 * stream, never held whole, so servers do not wait for each other; on one
 * server they go one after the other, each checked again after its wait.
 */
export const ADDON_HANDOVERS_AT_ONCE = 1;
const WAITING_FOR_ADDON = "Waiting for another add-on to be put in place";

/**
 * World conversions at once, across the panel: each asks for room on the
 * backup disk for its world, and two at once could each be given the same.
 */
export const WORLD_CONVERSIONS_AT_ONCE = 1;
const WAITING_FOR_WORLD = "Waiting for another world to be converted";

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

/** Work that only so many may do at once: those doing it, and those waiting for their turn. */
interface Gate {
  running: number;
  waiting: Array<() => void>;
}

// On globalThis, so that the routes share them even where each has its own
// copy of this module. The panel is one process.
const shared = globalThis as typeof globalThis & {
  __aetheraUploadHandOvers?: Map<string, HandOver>;
  __aetheraUploadTurns?: Map<string, Promise<void>>;
  __aetheraAddonGates?: Map<string, Gate>;
  __aetheraWorldGate?: Gate;
  __aetheraCancelledUploadsByOwner?: Map<string, Map<string, number>>;
};
/** The hand-overs running now, by "<owner>:<uploadId>". */
const handOvers = (shared.__aetheraUploadHandOvers ??= new Map());
const turns = (shared.__aetheraUploadTurns ??= new Map());
/** By server: the add-on hand-overs running now, and those waiting for their turn. Only servers with one. */
const addonGates = (shared.__aetheraAddonGates ??= new Map());
/** The world conversions running now, and those waiting for their turn. */
const worldGate = (shared.__aetheraWorldGate ??= { running: 0, waiting: [] });
/**
 * Uploads cancelled lately, by owner, then by upload id: until when a piece
 * of each is refused. Oldest first. Only owners with one.
 */
const cancelled = (shared.__aetheraCancelledUploadsByOwner ??= new Map());

/**
 * How long a piece of a cancelled upload is refused: one that was on its way
 * when the user cancelled arrives within this, and the browser never uses
 * the id of an upload again.
 */
const CANCELLED_FOR_MS = UPLOAD_IDLE_MS;
/**
 * The most cancels of one user remembered at once: their oldest is forgotten
 * first. A user's cancels make only their own forgotten.
 */
const CANCELLED_PER_USER = 64;
/**
 * The most cancels remembered at once, of all users: past it, the oldest of
 * the user with the most is forgotten first.
 */
const CANCELLED_MAX = 10_000;
const CANCELLED_TEXT = "This upload was cancelled";
const CANCELLED_CODE = "UPLOAD_CANCELLED";

/** Forgets the cancels of `owner` that have ended: the oldest come first. */
function forgetEnded(owner: string, now: number): void {
  const theirs = cancelled.get(owner);
  if (!theirs) return;
  for (const [uploadId, until] of theirs) {
    if (until > now) break;
    theirs.delete(uploadId);
  }
  if (theirs.size === 0) cancelled.delete(owner);
}

function cancelsRemembered(): number {
  let count = 0;
  for (const theirs of cancelled.values()) count += theirs.size;
  return count;
}

/** From now on, and for CANCELLED_FOR_MS, a first piece of the user's upload is refused. */
function rememberCancel(owner: string, uploadId: string): void {
  const now = Date.now();
  forgetEnded(owner, now);
  const theirs = cancelled.get(owner) ?? new Map<string, number>();
  cancelled.set(owner, theirs);
  theirs.delete(uploadId);
  while (theirs.size >= CANCELLED_PER_USER) theirs.delete(theirs.keys().next().value!);
  if (cancelsRemembered() >= CANCELLED_MAX) {
    for (const other of [...cancelled.keys()]) forgetEnded(other, now);
    cancelled.set(owner, theirs);
    while (cancelsRemembered() >= CANCELLED_MAX) {
      let most: [string, Map<string, number>] = [owner, theirs];
      for (const other of cancelled) if (other[1].size > most[1].size) most = other;
      const [whose, ids] = most;
      ids.delete(ids.keys().next().value!);
      if (ids.size === 0 && whose !== owner) cancelled.delete(whose);
    }
  }
  theirs.set(uploadId, now + CANCELLED_FOR_MS);
}

function wasCancelled(owner: string, uploadId: string): boolean {
  const until = cancelled.get(owner)?.get(uploadId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  forgetEnded(owner, Date.now());
  return false;
}

/**
 * Waits until fewer than `atOnce` are in the gate, and says the release, to
 * be called once. `onWait` is called when there is a wait.
 */
async function takeGate(gate: Gate, atOnce: number, onWait: () => Promise<void>): Promise<() => void> {
  const release = () => {
    const next = gate.waiting.shift();
    // The place goes to the next one directly.
    if (next) next();
    else gate.running--;
  };
  if (gate.running < atOnce) {
    gate.running++;
    return release;
  }
  // In the queue first: a release while the message is written must find this waiter.
  const turn = new Promise<void>((resolve) => gate.waiting.push(resolve));
  try {
    await onWait();
  } catch {
    // The message only tells the user; the turn is taken all the same.
  }
  await turn;
  return release;
}

/**
 * The gate an add-on of `server` waits at: the server's own where the add-on
 * goes to the disk as a stream (this machine, and a node whose runner writes
 * it as it arrives); the node's for a runner of before, which collects an
 * add-on whole before it writes it: one at a time in its memory. A runner
 * that has not said what it is in this process is taken for one of before.
 */
export function addonGateKey(server: { _id: unknown; host?: string | null }): string {
  const streamed = isLocalHost(server) || (runnerFactsOf(String(server.host))?.protocol ?? 0) >= ADDON_STREAM_PROTOCOL;
  return streamed ? `server:${String(server._id)}` : `node:${server.host}`;
}

/** Waits until fewer than ADDON_HANDOVERS_AT_ONCE add-ons go through the gate `key` (addonGateKey; see takeGate). */
export async function takeAddonGate(key: string, onWait: () => Promise<void>): Promise<() => void> {
  let gate = addonGates.get(key);
  if (!gate) addonGates.set(key, (gate = { running: 0, waiting: [] }));
  const release = await takeGate(gate, ADDON_HANDOVERS_AT_ONCE, onWait);
  return () => {
    release();
    // A gate is kept only while it holds or queues one.
    if (gate.running === 0 && gate.waiting.length === 0 && addonGates.get(key) === gate) {
      addonGates.delete(key);
    }
  };
}

/** Waits until fewer than WORLD_CONVERSIONS_AT_ONCE worlds are converted (see takeGate). */
export function takeWorldGate(onWait: () => Promise<void>): Promise<() => void> {
  return takeGate(worldGate, WORLD_CONVERSIONS_AT_ONCE, onWait);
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
  if (unfit) throw new HttpError(400, unfit, unfitCode(kind));
  if (size > ADDON_MAX_BYTES) throw addonTooLarge();
  // Not after a hundred MB have been sent: a server that runs is told at the start.
  if (offset === 0 && server.status !== "stopped") throw new HttpError(400, NOT_STOPPED_TEXT, NOT_STOPPED);
}

/**
 * Whether the top of a file tree may not have been read whole, so a world
 * folder may be missing from it: a tree as long as a tree may be, or one
 * whose budget ran out at its top, so that not one of its folders was read
 * (each is marked as cut, with nothing listed in it).
 */
function topMayBeCut(top: FileNode[]): boolean {
  if (top.length >= FILE_TREE_MAX_ENTRIES) return true;
  const folders = top.filter((node) => node.isDirectory);
  return folders.length > 0 && folders.every((node) => node.truncated === true && (node.children?.length ?? 0) === 0);
}

/**
 * Whether the server's folder holds a world: a top folder of a world's that
 * is a file, holds anything, or was not read whole. Names are compared
 * without case: on some file systems `World` is the folder `world`. Null
 * when the tree's top may have been cut: then it cannot be told.
 */
async function hasWorld(server: IServer): Promise<boolean | null> {
  const top = await hostFor(server).files.tree(serverRef(server));
  const world = top.some(
    (node) =>
      WORLD_FOLDERS.includes(node.name.toLowerCase()) &&
      (!node.isDirectory || (node.children?.length ?? 0) > 0 || node.truncated === true),
  );
  if (world) return true;
  return topMayBeCut(top) ? null : false;
}

/**
 * A world is put only into a server that is stopped, not moving, on a host
 * that can be reached, and that has no world yet (one that cannot be told is
 * refused too). `refused` makes what a refusal no later try mends is thrown
 * as; the others may pass.
 */
async function checkWorldServer(server: IServer, refused: (text: string, code?: string) => Error): Promise<void> {
  assertNotMoving(server);
  if (server.status !== "stopped") throw refused(NOT_STOPPED_TEXT, NOT_STOPPED);
  assertHostReachable(server);
  const world = await hasWorld(server);
  if (world === true) throw refused(HAS_WORLD_TEXT, HAS_WORLD);
  if (world === null) throw refused(WORLD_UNKNOWN_TEXT, WORLD_UNKNOWN);
}

/**
 * Refuses a piece for an id that names no upload, of an add-on the server
 * cannot take, or the first piece of a world the server cannot take: before
 * its body is read.
 */
export async function checkPiece(
  server: IServer,
  uploadId: string,
  purpose: UploadPurpose,
  size: number,
  offset: number,
): Promise<void> {
  checkId(uploadId);
  checkAddon(server, purpose, size, offset);
  // Not after gigabytes have been sent: the server is looked at when the upload starts.
  if (purpose === "world" && offset === 0) {
    await checkWorldServer(server, (text, code) => new HttpError(400, text, code));
  }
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
  await checkPiece(server, uploadId, purpose, size, offset);
  const key = keyOf(userId, uploadId);
  return inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    // A first piece that was on its way when the upload was cancelled starts
    // nothing again. A later one finds no upload: the staging refuses it.
    if (offset === 0 && wasCancelled(userId, uploadId)) throw new HttpError(410, CANCELLED_TEXT, CANCELLED_CODE);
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

/**
 * Removes the staged upload. Refused while its hand-over runs. A first piece
 * of it that comes after, one that was on its way when the user cancelled, is
 * refused (410) and starts nothing again: also when nothing of it had arrived
 * yet. A later piece finds no upload, and is refused by the staging.
 */
export async function cancelUpload(serverId: string, userId: string, uploadId: string): Promise<void> {
  checkId(uploadId);
  const key = keyOf(userId, uploadId);
  await inTurn(key, async () => {
    if (handOvers.has(key)) throw beingFinished();
    const store = panelStore().pieceUploads;
    const upload = await store.get(userId, uploadId);
    // The user's upload for another server is left as it is.
    if (upload && !isFor(upload, serverId)) throw notFound(NO_SUCH_UPLOAD);
    rememberCancel(userId, uploadId);
    // What the user has under this id without a record that can be read is
    // theirs alone: it goes, and the answer is the same as for nothing.
    await store.remove(userId, uploadId);
    if (!upload) throw notFound(NO_SUCH_UPLOAD);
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
 * Where the upload goes: a path for a file, a folder and a file name for an
 * add-on (the host checks the name), the server's world for a world (which
 * takes neither).
 */
function targetOf(purpose: string, body: { path?: unknown; filename?: unknown }): HandOverTarget {
  if (purpose === "world") {
    if (body.path !== undefined || body.filename !== undefined) {
      throw badRequest("A world goes into the server's world folders: no path or file name is taken");
    }
    return { world: true };
  }
  const kind = ADDON_KIND[purpose as UploadPurpose];
  if (!kind) return { path: pathOf(body) };
  const { filename } = body;
  if (typeof filename !== "string" || filename.length < 1 || Buffer.byteLength(filename, "utf8") > FILENAME_MAX_BYTES) {
    throw new HttpError(400, `A file name of 1 to ${FILENAME_MAX_BYTES} bytes is required`, ADDON_NAME);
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
  /** A world's restore job runs, or is being started: the upload is held until it has ended. */
  restoring?: boolean;
}

/** The hand-over of `run` is no longer under way: a finish after this starts anew. */
function letGo(run: HandOverRun): void {
  if (handOvers.get(run.key)?.jobId === run.jobId) handOvers.delete(run.key);
}

type HandOverTarget = { path: string } | { kind: AddonKind; filename: string } | { world: true };

/**
 * Progress written to the job one write after the other, at most once every
 * PROGRESS_EVERY_MS: the bytes sent of the upload, or a step and what it does.
 */
function jobProgress(jobId: string, size: number) {
  let writes: Promise<unknown> = Promise.resolve();
  let last = Date.now();
  const write = (update: { progress: number; message?: string }) => {
    const now = Date.now();
    if (now - last < PROGRESS_EVERY_MS) return;
    last = now;
    writes = writes.then(() => AsyncJobModel.updateOne({ _id: jobId, status: "running" }, update)).catch(() => {});
  };
  return {
    sent(bytes: number) {
      write({ progress: Math.min(99, Math.floor((bytes * 100) / size)) });
    },
    at(percent: number, message: string) {
      write({ progress: percent, message });
    },
    settled: () => writes,
  };
}

type JobProgress = ReturnType<typeof jobProgress>;

/** Removes the staged upload. A failure is only logged: the sweep removes it later. */
async function removeStaged(run: HandOverRun): Promise<void> {
  try {
    await panelStore().pieceUploads.remove(run.owner, run.uploadId);
  } catch (err) {
    console.warn(`[uploads] Could not remove the staged upload of job ${run.jobId}:`, err);
  }
}

/**
 * The staged upload is kept for another finish: it counts as open from now
 * on, as it did while its hand-over ran, however long that took. Else a
 * finish after a hand-over longer than UPLOAD_IDLE_MS would count as a new
 * upload, and be refused while the user has others open. A failure is only
 * logged: the finish is then counted as a new upload.
 */
async function keepStaged(run: HandOverRun): Promise<void> {
  try {
    await panelStore().pieceUploads.touch(run.owner, run.uploadId);
  } catch (err) {
    console.warn(`[uploads] Could not keep the staged upload of job ${run.jobId} open:`, err);
  }
}

/**
 * The job's work: hands the file over, removes the staged upload when it has
 * arrived or can never arrive, and ends the job as done or as an error that
 * says whether another finish may succeed. A world's upload is held, and
 * kept, until the restore that puts it in place has ended (worldRestoreEnded).
 */
async function runHandOver(run: HandOverRun): Promise<void> {
  let progress: JobProgress | null = null;
  let ending: Pick<IAsyncJob, "status" | "message"> & Partial<Pick<IAsyncJob, "progress" | "result" | "error">>;
  try {
    // All the work is in here, from its first step: whatever fails, the
    // upload is let go and the job ends.
    try {
      progress = jobProgress(run.jobId, run.size);
      const result = await handOver(run, progress);
      if (!("restoreJobId" in result)) await removeStaged(run);
      ending = { status: "done", progress: 100, message: "Done", result };
    } catch (err) {
      const final = isFinal(err);
      // Before it is let go of: a finish after this finds it open.
      if (final) await removeStaged(run);
      else await keepStaged(run);
      // A refusal of the upload's own is said in its own words, with its code;
      // anything else as a route would answer it, with the code the page says it by.
      const { text, code, limit } =
        err instanceof UploadRefused || err instanceof UploadRefusedForNow
          ? { text: err.message, code: err.code, limit: err instanceof UploadRefused ? err.limit : undefined }
          : publicError(err);
      const result = { canRetry: !final, ...(code ? { code } : {}), ...(limit !== undefined ? { limit } : {}) };
      ending = { status: "error", message: text, error: text, result };
    }
  } finally {
    // Let go before the job says it has ended: a finish after that starts anew.
    // A world whose restore runs is let go of when the restore has ended.
    if (!run.restoring) letGo(run);
  }
  await progress?.settled();
  await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, ending).catch((err) =>
    console.error(`[uploads] Could not record the end of job ${run.jobId}:`, err),
  );
}

/** The job's result: where a file is, the add-on that was put in place, or the job that restores a world. */
async function handOver(
  run: HandOverRun,
  progress: JobProgress,
): Promise<{ path: string } | { addon: AddonEntry } | { restoreJobId: string }> {
  await connectDB();
  const server = await ServerModel.findById(run.serverId);
  if (!server) throw serverGone();
  const { target } = run;
  if ("world" in target) return { restoreJobId: await handOverWorld(run, server, progress) };
  if ("path" in target) {
    await handOverFile(run, target.path, progress.sent);
    return { path: target.path };
  }
  return { addon: await handOverAddon(run, server, target, progress.sent) };
}

/** The server must not be moving (may pass) and must be stopped and take this kind (never mended). */
function checkAddonServer(server: IServer, kind: AddonKind): void {
  assertNotMoving(server);
  if (server.status !== "stopped") throw new UploadRefused(NOT_STOPPED_TEXT, NOT_STOPPED);
  // The loader may have changed since the pieces were sent.
  const unfit = addonKindFits(server, kind);
  if (unfit) throw new UploadRefused(unfit, unfitCode(kind));
}

/**
 * Puts an add-on in place: the server must be stopped (a refusal no finish
 * mends) and not moving (one that may pass). The file, at most ADDON_MAX_BYTES
 * (checked before it is read), goes to the host as a stream: never held whole
 * by the panel. One add-on of a server at a time; another server's goes at
 * once, but on a node whose runner holds it whole (addonGateKey).
 */
async function handOverAddon(
  run: HandOverRun,
  server: IServer,
  target: { kind: AddonKind; filename: string },
  sent: (bytes: number) => void,
): Promise<AddonEntry> {
  checkAddonServer(server, target.kind);
  if (run.size > ADDON_MAX_BYTES) throw new UploadRefused(addonTooLarge().message, TOO_LARGE_CODE);

  // One add-on of the server at a time (of the node, with a runner of before); the job waits for its turn.
  const release = await takeAddonGate(addonGateKey(server), async () => {
    await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, { message: WAITING_FOR_ADDON }).catch(() => {});
  });
  try {
    await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, { message: HANDING_OVER }).catch(() => {});
    // The wait may have changed the server: look again before reading the file.
    const now = await ServerModel.findById(run.serverId);
    if (!now) throw serverGone();
    checkAddonServer(now, target.kind);
    const staged = await stagedStream(run, sent, run.size);
    try {
      return await uploadAddonStream(run.serverId, target.kind, target.filename, staged.stream, run.size, run.owner);
    } catch (err) {
      // The server was started while this waited: as final as when it was seen at the start.
      if (err instanceof ServerNotStoppedError) throw new UploadRefused(NOT_STOPPED_TEXT, NOT_STOPPED);
      throw err;
    } finally {
      await staged.close();
    }
  } finally {
    release();
  }
}

type Refusal = (text: string, code?: string) => Error;

const refusedForGood: Refusal = (text, code) => new UploadRefused(text, code);

/**
 * After a restore of the same upload into the server failed: a world the
 * server has now may be what that restore left of it. That refusal is for
 * now, and the upload is kept: the user clears the world folder, as the page
 * tells them, and tries again without sending the zip again. Any other is
 * for good, as always.
 */
const refusedUntilCleared: Refusal = (text, code) =>
  code === HAS_WORLD ? new UploadRefusedForNow(text, code) : new UploadRefused(text, code);

/** Whether a restore of this upload into its server ended in an error before. */
async function restoreFailedBefore(run: HandOverRun): Promise<boolean> {
  const failed = await AsyncJobModel.exists({
    type: "backup:restore",
    status: "error",
    "payload.uploadId": run.uploadId,
    "payload.actorId": run.owner,
    "payload.serverId": run.serverId,
  });
  return failed !== null;
}

/**
 * Refuses a world of `unpacked` bytes that the disk of the server's host has
 * no room for, with a margin left free besides. A node also keeps the
 * converted archive, `archive` bytes, copied to it until the unpack has ended:
 * it is counted there, on the disk of the node's backup folder, where the copy
 * goes (the same as the servers', or one of its own). On the panel's machine
 * the archive is on its disk already when the free space is read. No room is
 * refused for good: freeing space is the user's to do, and another finish
 * would convert the world all over again. A disk whose free space the host
 * cannot tell is refused for now.
 */
async function checkRoomForWorld(server: IServer, unpacked: number, archive: number): Promise<void> {
  const capacity = await hostFor(server).system.capacity();
  const { data, backup } = capacity.disk;
  if (!data || !Number.isFinite(data.free)) throw new UploadRefusedForNow(ROOM_UNKNOWN_TEXT, ROOM_UNKNOWN);
  const fits = (free: number, bytes: number) => free >= bytes + receiveMargin(bytes);
  const room = isLocalHost(server)
    ? fits(data.free, unpacked)
    : backup && !onSameDisk(data, backup)
      ? fits(data.free, unpacked) && fits(backup.free, archive)
      : fits(data.free, unpacked + archive);
  if (!room) throw new UploadRefused(NO_ROOM_TEXT, NO_ROOM);
}

/**
 * Puts a world zip in place as the server's world, and says the restore job
 * that does it. The server is checked first, the zip is converted on the
 * panel's machine, one world at a time, into a restore copy laid out as a
 * server's world (a zip that unpacks to far more than itself is refused for
 * good), the server is checked again, and so is the room on its host's disk
 * for what the world unpacks to (refused for good when there is none), and a
 * restore job unpacks the copy into its world folders. The existing world is
 * never written to: a server with one is refused, for good unless a restore
 * of this upload failed before (what it left may be that world: the upload is
 * kept until the folder is cleared, refusedUntilCleared). The copy is removed once it
 * is not read any more: after it was copied to a node, when the restore has
 * ended, and whenever this fails. The upload is held until the restore has
 * ended: removed when the world is in place, kept for another finish when not.
 */
async function handOverWorld(run: HandOverRun, server: IServer, progress: JobProgress): Promise<string> {
  const refused = (await restoreFailedBefore(run)) ? refusedUntilCleared : refusedForGood;
  await checkWorldServer(server, refused);

  const local = getLocalHost();
  const location = restoreCopyLocation();
  let removal: Promise<void> | null = null;
  const removeCopy = () =>
    (removal ??= local.backups.remove(location).catch((err) =>
      console.warn(`[uploads] Could not remove the converted world of job ${run.jobId}:`, err),
    ));

  try {
    const result = await convertWorld(run, location, progress, refused);
    if (result.type !== "world:convert" || result.location !== location) {
      throw new Error("The world was converted into another place than it was asked to be");
    }
    if (!Number.isSafeInteger(result.unpacked) || result.unpacked < 0) {
      throw new Error("The world's conversion did not say how large the world is");
    }
    if (!Number.isSafeInteger(result.size) || result.size < 0) {
      throw new Error("The world's conversion did not say how large its archive is");
    }

    // The conversion may have taken long: the server is looked at again.
    const now = await ServerModel.findById(run.serverId);
    if (!now) throw serverGone();
    await checkWorldServer(now, refused);
    // The restore unpacks the world on the server's host, which must have room for it.
    await checkRoomForWorld(now, result.unpacked, result.size);

    // Held from here: the restore may end before this has its job.
    run.restoring = true;
    const job = await restoreArchiveViaWorker({ location }, run.serverId, ["world"], run.owner, {
      payload: { uploadId: run.uploadId },
      afterCopy: () => void removeCopy(),
      ended: (done) => worldRestoreEnded(run, done),
    });
    return job._id.toString();
  } catch (err) {
    // No restore was started.
    run.restoring = false;
    await removeCopy();
    // The zip itself is at fault: another finish with it ends the same way.
    if (err instanceof JobInputError) throw new UploadRefused(err.message, err.code, err.limit);
    throw err;
  }
}

/**
 * The end of the restore that puts a world upload in place: the upload is
 * removed when the world is in place, and kept when not, for a finish that
 * converts and restores it again; either way it is let go of.
 */
async function worldRestoreEnded(run: HandOverRun, done: boolean): Promise<void> {
  try {
    if (done) await removeStaged(run);
    else await keepStaged(run);
  } finally {
    run.restoring = false;
    letGo(run);
  }
}

/**
 * Converts the world zip into the restore copy at `location`, one world at a
 * time across the panel: the job waits for its turn, and says so. A server
 * that changed during the wait is looked at again first.
 */
async function convertWorld(
  run: HandOverRun,
  location: string,
  progress: JobProgress,
  refused: Refusal,
): Promise<BackupJobResult> {
  let waited = false;
  const release = await takeWorldGate(async () => {
    waited = true;
    await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, { message: WAITING_FOR_WORLD }).catch(() => {});
  });
  try {
    if (waited) {
      await AsyncJobModel.updateOne({ _id: run.jobId, status: "running" }, { message: HANDING_OVER }).catch(() => {});
      const now = await ServerModel.findById(run.serverId);
      if (!now) throw serverGone();
      await checkWorldServer(now, refused);
    }
    return await getLocalHost().backups.runJob(
      { type: "world:convert", staged: panelStore().pieceUploads.fileName(run.owner, run.uploadId), into: location },
      {
        onProgress: ({ percent, message }: BackupProgress) =>
          progress.at(Math.min(CONVERSION_PERCENT, Math.floor((percent * CONVERSION_PERCENT) / 100)), message),
      },
    );
  } finally {
    release();
  }
}

/**
 * The staged upload as a stream, read a piece at a time as it is pulled,
 * with the bytes read so far told to `sent`. With `size`, a file that holds
 * other than that many bytes fails the stream. `close` lets go of the staged
 * file however its reader ended, read or not.
 */
async function stagedStream(
  run: HandOverRun,
  sent: (bytes: number) => void,
  size?: number,
): Promise<{ stream: ReadableStream<Uint8Array>; close: () => Promise<void> }> {
  const reader = (await panelStore().pieceUploads.open(run.owner, run.uploadId)).getReader();
  let count = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          if (size !== undefined && count !== size) controller.error(new Error("The staged upload is shorter than it said"));
          else controller.close();
          return;
        }
        count += value.byteLength;
        if (size !== undefined && count > size) {
          controller.error(new UploadRefused("The staged upload is larger than it said"));
          return;
        }
        sent(count);
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { stream, close: () => reader.cancel().catch(() => {}) };
}

async function handOverFile(run: HandOverRun, path: string, sent: (bytes: number) => void): Promise<void> {
  const staged = await stagedStream(run, sent);
  try {
    await uploadFileStream(run.serverId, path, staged.stream, run.owner);
  } finally {
    // The staged file is closed however the host's call ended, read or not.
    await staged.close();
  }
}
