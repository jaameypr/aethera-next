import path from "node:path";
import { lstat, mkdir, stat, statfs } from "node:fs/promises";
import {
  assertComponents,
  convertWorldZip,
  importStagedArchive,
  packArchive,
  restoreGrowth,
  unpackArchive,
  WORLD_ZIP_UNREADABLE,
  ZipRefused,
  type ArchiveProgress,
  type RestoreGrowth,
} from "../local/backup-archives";
import { claimRoom, inodeMargin, inodesPromisedOn, NO_DISK_ROOM, promisedOn } from "../local/disk-room";
import { claimRoomFor, claimsFolder, watchClaims, type RoomClaim } from "../local/room-claims";
import { uploadRests } from "../local/upload-rests";
import { HostError, isHostError, JobInputError } from "../errors";
import { receiveMargin } from "../limits";
import { RESTORE_NO_ROOM_COW_TEXT, RESTORE_NO_ROOM_TEXT } from "../rules/restore-room";
import {
  assertServerRef,
  isInsideDir,
  isPlainName,
  isRestoreCopyLocation,
  PACK_UPLOAD_FOLDER,
  PIECE_UPLOAD_FILE,
  PIECE_UPLOAD_FOLDER,
  resolveInside,
  RESTORE_COPY_FOLDER,
} from "../paths";
import type { BackupJob, BackupJobResult, ServerRef } from "../types";

/**
 * The backup worker: a process of its own for the heavy disk work of
 * backups, built from the host code (scripts/backup-worker.js starts it).
 *
 *   node scripts/backup-worker.js
 *
 * Standard input, one JSON document:
 *
 *   { "dirs": { "data": "/abs/run", "backup": "/abs/backup",
 *               "upload": "/abs/world_upload"   (optional: whose uploads count in a check of room) },
 *     "progressEveryMs": 30000   (optional: at most one line per this while reading)
 *     "folder": "<the server's folder in the data directory, when it is not
 *                <project>-<identifier> but the older <identifier>>",
 *     "job":  { "type": "backup:create",  "server": { id, projectKey, identifier },
 *               "filename": "x.tar.gz", "components": ["world"] }
 *           | { "type": "backup:restore", "server": {...},
 *               "location": "<server id>/x.tar.gz", "components": ["world"] }
 *           | { "type": "backup:import",  "staged": "imports/upload-<id>.tmp",
 *               "filename": "x.zip" }
 *           | { "type": "world:convert",  "staged": "upload-<owner>-<id>.tmp",
 *               "into": "restores/<uuid>.tar.gz" } }
 *
 * A job names a server and paths relative to the backup directory, never an
 * absolute path. Where the server's folder is, is worked out here, and
 * anything outside the two directories is refused. A server's folder is
 * reached only through the host's handle-anchored file code
 * (local/contained-file, through local/backup-archives).
 *
 * A world:convert reads one upload in pieces (in `.uploads-in-pieces` in the
 * data directory) and writes one new restore copy; it touches nothing else,
 * and leaves the upload for the panel to remove.
 *
 * Standard output, one JSON document per line:
 *
 *   {"t":"progress","percent":40,"message":"Packing… (200 files)"}
 *   {"t":"result","result":{...}}        once, at the end, exit code 0
 *   {"t":"error","message":"..."}        once, at the end, exit code 1
 *   {"t":"error","message":"...","input":true,"code":"NO_WORLD"}
 *                                        the same, for a job that failed for
 *                                        what it was given (a world zip that
 *                                        holds no world or cannot be read):
 *                                        another run with it fails the same
 *                                        way. `code`, where there is one,
 *                                        names why: NO_WORLD, ZIP_OVERLAP,
 *                                        WORLD_RATIO, ZIP_ENTRIES,
 *                                        ZIP_TOO_LARGE, ZIP_SIZE_MISMATCH,
 *                                        ZIP_UNREADABLE; and
 *                                        `limit` the bytes it names
 *                                        (ZIP_TOO_LARGE)
 *   {"t":"error","message":"...","code":"NO_DISK_ROOM"}
 *                                        the same, for a refusal of the
 *                                        host's that another run may mend (no
 *                                        room on the disk): `code` names it
 *
 * A restore reads its archive once before it unpacks anything, for what the
 * archive adds to the server's disk (restoreGrowth: bytes and inodes), and
 * says how much of it it has read meanwhile ("Checking the free space… (40
 * %)"). It is refused with RESTORE_NO_ROOM_TEXT (NO_DISK_ROOM) when that and
 * the margin a disk keeps do not fit into what is free there, less what is
 * promised on it: the rests of the panel's uploads in pieces (their records)
 * and the claims of other restores, conversions and downloads (room-claims),
 * their inodes too. On a disk that copies on write, where it would fit were
 * what the files it writes over take freed, it is refused with
 * RESTORE_NO_ROOM_COW_TEXT instead. What it adds is claimed on the disk while
 * it unpacks, and the claim shrinks as entries are written; a world
 * conversion claims its copy.
 *
 * A create's result says the SHA-256 of the archive as it was written
 * (`sha256`), which the panel keeps with the backup. A world:convert's says
 * where the restore copy is, how large, and how many bytes the world unpacks
 * to: `{ location, size, unpacked }`.
 */

const IMPORT_FOLDER = "imports";
const NOT_AN_UPLOAD = "Not an upload to convert";
const FOR_A_WORLD = "in the backup folder for the converted world";

type Line =
  | { t: "progress"; percent: number; message: string }
  | { t: "result"; result: BackupJobResult }
  | { t: "error"; message: string; input?: true; code?: string; limit?: number };

interface Dirs {
  data: string;
  backup: string;
  /** Where users' files are: only what their uploads promise is read there. */
  upload?: string;
}

function say(line: Line): void {
  process.stdout.write(JSON.stringify(line) + "\n");
}

// ---------------------------------------------------------------------------
// How far it is
// ---------------------------------------------------------------------------

let lastProgress = { percent: 0, message: "Starting…" };
let lastProgressAt = Date.now();
let bytesRead = 0;
/** At most one line per this many ms while bytes are read (see sawBytes). */
let progressEveryMs = 30_000;

function setProgress(percent: number, message: string): void {
  lastProgress = { percent, message };
  lastProgressAt = Date.now();
  say({ t: "progress", percent, message });
}

/**
 * Counts bytes read from the server's files or an archive. While bytes keep
 * coming, a line is said at least every progressEveryMs, so a large file on
 * a slow disk does not look like a worker that hangs. A worker that reads
 * nothing says nothing, and whoever started it may end it.
 */
function sawBytes(count: number): void {
  bytesRead += count;
  if (Date.now() - lastProgressAt < progressEveryMs) return;
  const base = lastProgress.message.replace(/ \(\d+ MB read\)$/, "");
  setProgress(lastProgress.percent, `${base} (${Math.floor(bytesRead / 1024 / 1024)} MB read)`);
}

// ---------------------------------------------------------------------------
// What a job may name
// ---------------------------------------------------------------------------

function assertDirs(dirs: unknown): asserts dirs is Dirs {
  const d = dirs as { data?: unknown; backup?: unknown; upload?: unknown } | null;
  if (
    !d ||
    typeof d.data !== "string" ||
    typeof d.backup !== "string" ||
    !path.isAbsolute(d.data) ||
    !path.isAbsolute(d.backup) ||
    (d.upload !== undefined && (typeof d.upload !== "string" || !path.isAbsolute(d.upload)))
  ) {
    throw new Error("The data and backup directories are missing");
  }
}

/**
 * A server's folder: `<project>-<identifier>`, or the folder of the older
 * naming, `<identifier>`, when whoever started the worker names it as the
 * server's (only the panel knows whether another server could claim it).
 */
function serverFolder(dataDir: string, server: unknown, folder: unknown): string {
  assertServerRef(server);
  const own = `${server.projectKey}-${server.identifier}`;
  if (folder !== undefined && folder !== own && folder !== server.identifier) {
    throw new Error("Not the folder of this server");
  }
  return path.resolve(dataDir, (folder as string | undefined) ?? own);
}

/** A location with forward slashes, whatever the system's separator is. */
function locationOf(backupDir: string, file: string): string {
  return path.relative(backupDir, file).split(path.sep).join("/");
}

// ---------------------------------------------------------------------------
// The jobs
// ---------------------------------------------------------------------------

function counting(every: number, report: (count: number) => void): ArchiveProgress {
  let count = 0;
  return {
    onFile() {
      count++;
      if (count % every === 0) report(count);
    },
    onBytes: sawBytes,
  };
}

async function runCreate(dirs: Dirs, job: Extract<BackupJob, { type: "backup:create" }>, folder: unknown) {
  assertComponents(job.components);
  if (!isPlainName(job.filename)) throw new Error("Backup file name must be a plain file name");
  const from = serverFolder(dirs.data, job.server, folder);
  const destDir = path.join(dirs.backup, (job.server as ServerRef).id);
  await mkdir(destDir, { recursive: true });
  const archive = path.join(destDir, job.filename);

  setProgress(5, "Building archive…");
  const { size, sha256 } = await packArchive(
    from,
    archive,
    job.components,
    counting(200, (count) =>
      setProgress(Math.min(85, 5 + Math.floor(count / 20)), `Packing… (${count} files)`),
    ),
  );
  return { type: "backup:create" as const, location: locationOf(dirs.backup, archive), size, sha256 };
}

async function runRestore(dirs: Dirs, job: Extract<BackupJob, { type: "backup:restore" }>, folder: unknown) {
  assertComponents(job.components);
  const into = serverFolder(dirs.data, job.server, folder);
  const archive = resolveInside(dirs.backup, job.location, "Backup is outside the backup directory");

  // Nothing is unpacked that the disk has not room for: the archive itself
  // is read for what it adds, never what anyone said of it. What it adds is
  // promised on the disk until it is unpacked.
  setProgress(3, CHECKING);
  const room = await claimRoomForRestore(dirs, archive, into, job.components);
  const shrink = shrinking(room);
  try {
    setProgress(5, "Extracting backup…");
    const progress = counting(200, (count) =>
      setProgress(Math.min(85, 5 + Math.floor(count / 50)), `Extracting… (${count} files)`),
    );
    let begun = 0;
    await unpackArchive(archive, into, job.components, {
      ...progress,
      onFile() {
        progress.onFile?.();
        // The entries before this one are written whole: what they add is on the disk.
        shrink.written(begun++);
      },
      onPhase: (phase) => {
        if (phase === "ownership") setProgress(92, "Fixing file ownership…");
      },
    });
  } finally {
    await shrink.settled();
    await room.claim();
  }
  return { type: "backup:restore" as const };
}

const MIB = 1024 * 1024;

/**
 * Copy-on-write file systems, by the type statfs says: what a file takes
 * there may stay taken when it is written over (a reflinked copy,
 * compression). btrfs, XFS, ZFS and bcachefs. Not overlayfs (a container's
 * own folders): a server's files there are of its upper layer, written over
 * as on the disk below; one of an image's layer would be copied up whole,
 * which is not counted.
 */
const COPY_ON_WRITE = new Set([0x9123683e, 0x58465342, 0x2fc12fc1, 0xca451a4e]);

const noRoom = () => new HostError("REFUSED", RESTORE_NO_ROOM_TEXT, { reason: NO_DISK_ROOM });
const noRoomCow = () => new HostError("REFUSED", RESTORE_NO_ROOM_COW_TEXT, { reason: NO_DISK_ROOM });

const CHECKING = "Checking the free space…";

/** A restore's promise of room (a claim), and what it adds after each entry it unpacks, in their order. */
interface RestoreRoom {
  claim: RoomClaim;
  total: RestoreGrowth;
  bytesAfter: number[];
  inodesAfter: number[];
}

/**
 * Says how much of the archive (`size` bytes) is read while it is checked:
 * at each tenth of it, and at each percent once a second has passed since
 * the last line.
 */
function scanProgress(size: number): (count: number) => void {
  let read = 0;
  let said = 0;
  return (count) => {
    read += count;
    const percent = size > 0 ? Math.min(100, Math.floor((read * 100) / size)) : 100;
    if (percent > said && (Math.floor(percent / 10) > Math.floor(said / 10) || Date.now() - lastProgressAt >= 1000)) {
      said = percent;
      setProgress(3, `${CHECKING} (${percent} %)`);
    }
    sawBytes(count);
  };
}

/**
 * Refuses a restore of `archive` into `into` when what it adds to the disk
 * (restoreGrowth: bytes, and inodes for its files and folders) and the margin
 * a disk keeps do not fit into what is free there, less what uploads, other
 * restores and downloads promised on that disk. The archive is read only as
 * far as it fits. Then promises what it adds on the disk, bytes and inodes
 * (a claim), and checks again with every promise made meanwhile. On a disk
 * that copies on write, an archive that would fit only were what the files it
 * writes over take freed is read to its end, and refused with a hint
 * (RESTORE_NO_ROOM_COW_TEXT) if all of it would. How much the disk holds is
 * not told to whoever asked: the numbers go to the log.
 */
async function claimRoomForRestore(
  dirs: Dirs,
  archive: string,
  into: string,
  components: Extract<BackupJob, { type: "backup:restore" }>["components"],
): Promise<RestoreRoom> {
  // The server's folder, or the data directory it goes into while it is not there.
  const on = (await isThere(into, "folder")) ? into : dirs.data;
  const fs = await statfs(on);
  const free = Number(fs.bavail) * Number(fs.bsize);
  const promised = await promisedOn(on);
  // A file system that does not count inodes (files 0) has no end of them.
  const inodesFree = Number(fs.files) > 0 ? Number(fs.ffree) : Infinity;
  const inodesPromised = await inodesPromisedOn(on);
  const disk = { block: Number(fs.bsize), gross: COPY_ON_WRITE.has(Number(fs.type)) };
  const fitsIn = (bytes: number, inodes: number) =>
    bytes + receiveMargin(bytes) <= free - promised && inodes + inodeMargin(inodes) <= inodesFree - inodesPromised;
  let seen: RestoreGrowth = { bytes: 0, inodes: 0 };
  let onlyIfFreed = false;
  const bytesAfter: number[] = [];
  const inodesAfter: number[] = [];
  const size = (await stat(archive).catch(() => null))?.size ?? 0;
  const tellNoRoom = (what: string, bytes: number) => {
    const inodes = Number.isFinite(inodesFree) ? `${inodesFree} inodes free` : "inodes not counted";
    console.warn(
      `[disk] ${what}: more than ${Math.floor((bytes + receiveMargin(bytes)) / MIB)} MiB needed ` +
        `and ${seen.inodes + inodeMargin(seen.inodes)} inodes (with room to spare), ${Math.floor(free / MIB)} MiB ` +
        `free (${Math.ceil(promised / MIB)} MiB of it promised), ${inodes}` +
        (inodesPromised > 0 ? ` (${inodesPromised} of them promised)` : ""),
    );
  };
  const growth = await restoreGrowth(
    archive,
    into,
    components,
    disk,
    (sofar, writtenOver) => {
      seen = { ...sofar };
      bytesAfter.push(sofar.bytes);
      inodesAfter.push(sofar.inodes);
      if (fitsIn(sofar.bytes, sofar.inodes)) return true;
      // Read on, to tell whether all of it would fit were what is written over freed.
      if (disk.gross && fitsIn(sofar.bytes - writtenOver, sofar.inodes)) {
        onlyIfFreed = true;
        return true;
      }
      return false;
    },
    () => {
      tellNoRoom(RESTORE_NO_ROOM_TEXT, seen.bytes);
      return noRoom();
    },
    { onBytes: scanProgress(size) },
  );
  if (onlyIfFreed) {
    tellNoRoom(RESTORE_NO_ROOM_COW_TEXT, growth.bytes);
    throw noRoomCow();
  }
  try {
    const claim = await claimRoomFor({
      claims: claimsFolder(dirs.data),
      dir: on,
      bytes: growth.bytes,
      inodes: growth.inodes,
      what: "on the server's disk to restore this backup",
    });
    return { claim, total: { ...growth }, bytesAfter, inodesAfter };
  } catch (err) {
    if (isHostError(err) && err.reason === NO_DISK_ROOM) throw noRoom();
    throw err;
  }
}

/** At most one smaller claim a second, unless an eighth of it or more is written since the last. */
const SHRINK_EVERY_MS = 1000;

/**
 * Shrinks a restore's claim as it unpacks: to what the entries not written
 * whole yet add. Called with the entries written whole; says when the last
 * shrink is written.
 */
function shrinking(room: RestoreRoom): { written(entries: number): void; settled(): Promise<void> } {
  let pending: Promise<void> = Promise.resolve();
  let busy = false;
  let lastAt = Date.now();
  let claimed = { ...room.total };
  return {
    written(entries) {
      if (busy || entries <= 0 || entries > room.bytesAfter.length) return;
      const next = {
        bytes: Math.max(0, room.total.bytes - room.bytesAfter[entries - 1]),
        inodes: Math.max(0, room.total.inodes - room.inodesAfter[entries - 1]),
      };
      const much = (before: number, after: number, all: number) => all > 0 && (before - after) * 8 >= all;
      const due =
        Date.now() - lastAt >= SHRINK_EVERY_MS ||
        much(claimed.bytes, next.bytes, room.total.bytes) ||
        much(claimed.inodes, next.inodes, room.total.inodes);
      if (!due || (next.bytes >= claimed.bytes && next.inodes >= claimed.inodes)) return;
      busy = true;
      lastAt = Date.now();
      pending = room.claim
        .resize(next.bytes, next.inodes)
        .then(
          () => {
            claimed = next;
          },
          (err) => console.warn("[disk] Could not shrink the room a restore promised:", err),
        )
        .finally(() => {
          busy = false;
        });
    },
    settled: () => pending,
  };
}

async function runImport(dirs: Dirs, job: Extract<BackupJob, { type: "backup:import" }>) {
  const importDir = path.join(dirs.backup, IMPORT_FOLDER);
  const staged = resolveInside(dirs.backup, job.staged, "Import source is outside the import directory");
  if (!isInsideDir(importDir, staged) || staged === path.resolve(importDir)) {
    throw new Error("Import source is outside the import directory");
  }

  setProgress(5, "Detecting archive format…");
  let files = 0;
  const stored = await importStagedArchive(importDir, staged, job.filename, {
    onFile() {
      files++;
      if (files % 50 === 0) {
        setProgress(Math.min(88, 10 + Math.floor(files / 10)), `Converting… (${files} files)`);
      }
    },
    onBytes: sawBytes,
    onPhase(phase) {
      if (phase === "zip") setProgress(10, "Converting ZIP to tar.gz…");
      if (phase === "scan") setProgress(20, "Scanning archive contents…");
    },
  });
  setProgress(90, "Detecting components…");

  return {
    type: "backup:import" as const,
    location: locationOf(dirs.backup, stored.file),
    size: stored.size,
    storedFilename: stored.storedFilename,
    components: stored.components,
  };
}

/** Inflate's codes that are about the zip's bytes: anything else of inflate's is the system's. */
const ZIP_FAULTS = new Set(["Z_DATA_ERROR", "Z_BUF_ERROR", "Z_NEED_DICT"]);

/**
 * What a world's conversion failed with. A failure of the disk or the system
 * carries a code (a full disk, an I/O error, a file that cannot be opened,
 * inflate out of memory) or is a RangeError without one (memory that cannot
 * be had), and is said as it is: another try may pass. Anything else is the
 * zip's own, and another try with it fails the same way (JobInputError): a
 * refusal of what it holds in its own words, and what the zip reader or
 * inflate says of a zip they cannot read after plain words of what it means.
 */
function conversionFailure(err: unknown): unknown {
  if (err instanceof ZipRefused) return new JobInputError(err.message, err.code, err.limit);
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" ? !ZIP_FAULTS.has(code) : err instanceof RangeError) return err;
  const said = err instanceof Error ? err.message : String(err);
  return new JobInputError(`${WORLD_ZIP_UNREADABLE} (${said})`, "ZIP_UNREADABLE");
}

/** Whether `file` is there as a plain file or a folder, and not as a link to one. */
async function isThere(file: string, kind: "file" | "folder"): Promise<boolean> {
  const seen = await lstat(file).catch(() => null);
  return seen !== null && (kind === "file" ? seen.isFile() : seen.isDirectory());
}

async function runWorldConvert(dirs: Dirs, job: Extract<BackupJob, { type: "world:convert" }>) {
  // An upload in pieces by its plain name, and a restore copy as the panel names one.
  if (typeof job.staged !== "string" || !PIECE_UPLOAD_FILE.test(job.staged) || !isRestoreCopyLocation(job.into)) {
    throw new Error(NOT_AN_UPLOAD);
  }
  const uploads = path.join(dirs.data, PIECE_UPLOAD_FOLDER);
  const staged = path.join(uploads, job.staged);
  const restores = path.join(dirs.backup, RESTORE_COPY_FOLDER);
  const into = resolveInside(dirs.backup, job.into, NOT_AN_UPLOAD);

  // Nothing is read or written through a link: not the upload or its folder,
  // not the restore copies' folder. The copy is a new file (see convertZipToTarGz).
  if (!(await isThere(uploads, "folder")) || !(await isThere(staged, "file"))) {
    throw new Error(NOT_AN_UPLOAD);
  }
  await mkdir(restores, { recursive: true }).catch(async (err: unknown) => {
    // Something else in its place (a link, maybe to nowhere) is refused below.
    if (!(await lstat(restores).then(() => true, () => false))) throw err;
  });
  const taken = await lstat(into).then(
    () => true,
    (err: { code?: string }) => err.code !== "ENOENT",
  );
  if (!(await isThere(restores, "folder")) || taken) throw new Error(NOT_AN_UPLOAD);

  setProgress(5, "Looking for the world in the zip…");
  let files = 0;
  const progress: ArchiveProgress = {
    onFile() {
      files++;
      if (files % 50 === 0) {
        setProgress(Math.min(88, 10 + Math.floor(files / 10)), `Converting… (${files} files)`);
      }
    },
    onBytes: sawBytes,
    onPhase(phase) {
      if (phase === "zip") setProgress(10, "Converting the world…");
    },
  };
  let unpacked: number;
  // Room for the world itself, on the disk of the restore copies: promised
  // there while the copy is written (less what of it is).
  let takeBack = async () => {};
  try {
    const room = async (bytes: number) => {
      takeBack = await claimRoomFor({ claims: claimsFolder(dirs.data), dir: restores, bytes, what: FOR_A_WORLD, file: into });
    };
    ({ unpacked } = await convertWorldZip(staged, into, progress, room));
  } catch (err) {
    throw conversionFailure(err);
  } finally {
    await takeBack();
  }

  return {
    type: "world:convert" as const,
    location: locationOf(dirs.backup, into),
    size: (await stat(into)).size,
    unpacked,
  };
}

/**
 * Counts, in every check of room this worker makes, what the panel's uploads
 * in pieces still have to bring (their records, in the data, backup and
 * upload directories) and what is claimed on the host's disks (room-claims): the
 * same promises the panel's checks count.
 */
function watchPromises(dirs: Dirs): void {
  claimRoom(uploadRests(() => path.join(dirs.data, PIECE_UPLOAD_FOLDER)));
  claimRoom(uploadRests(() => path.join(dirs.backup, IMPORT_FOLDER)));
  claimRoom(uploadRests(() => path.join(dirs.data, PACK_UPLOAD_FOLDER)));
  const { upload } = dirs;
  if (upload !== undefined) claimRoom(uploadRests(() => path.join(upload, PIECE_UPLOAD_FOLDER)));
  watchClaims(claimsFolder(dirs.data));
}

/** Runs the job `input` describes and says what came of it. */
export async function run(input: string): Promise<BackupJobResult> {
  const parsed = (JSON.parse(input) ?? {}) as {
    dirs?: unknown;
    job?: unknown;
    folder?: unknown;
    progressEveryMs?: unknown;
  };
  const every = parsed.progressEveryMs;
  if (typeof every === "number" && Number.isFinite(every) && every > 0) progressEveryMs = every;
  const job = parsed.job as BackupJob | undefined;
  if (!job || typeof job !== "object") throw new Error("No job given");
  assertDirs(parsed.dirs);
  const { data, backup, upload } = parsed.dirs;
  const dirs: Dirs = {
    data: path.resolve(data),
    backup: path.resolve(backup),
    ...(upload !== undefined ? { upload: path.resolve(upload) } : {}),
  };
  watchPromises(dirs);

  if (job.type === "world:convert") return runWorldConvert(dirs, job);
  if (job.type === "backup:import") return runImport(dirs, job);
  if (job.type === "backup:restore") return runRestore(dirs, job, parsed.folder);
  if (job.type === "backup:create") return runCreate(dirs, job, parsed.folder);
  throw new Error(`Unknown job type: ${String((job as { type?: unknown }).type)}`);
}

function readInput(): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
    });
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", reject);
  });
}

/**
 * What an error line says of a failure besides its text: a failure for what
 * the job was given, with its code and limit; a refusal of the host's that
 * another run may mend, with what it is (NO_DISK_ROOM); nothing for anything
 * else.
 */
function failureOf(err: unknown): Omit<Extract<Line, { t: "error" }>, "t" | "message"> {
  if (err instanceof JobInputError) {
    return {
      input: true,
      ...(err.code ? { code: err.code } : {}),
      ...(err.limit !== undefined ? { limit: err.limit } : {}),
    };
  }
  if (isHostError(err) && err.code === "REFUSED" && err.reason) return { code: err.reason };
  return {};
}

/** Reads the job from standard input, runs it, answers and ends the process. */
export async function main(): Promise<void> {
  let code = 0;
  try {
    say({ t: "result", result: await run(await readInput()) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    say({ t: "error", message, ...failureOf(err) });
    code = 1;
  }
  // Leave once the last line is out; a pipe is written to asynchronously.
  process.stdout.write("", () => process.exit(code));
}

// Started as a file of its own (the built worker): run.
if (require.main === module) void main();
