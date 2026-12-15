import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { mkdir, open as fsOpen, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import path from "node:path";
import { createGzip, createGunzip } from "node:zlib";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { decode as decodeTarHeader, decodePax } from "tar-stream/headers";
import yauzl from "yauzl";
import {
  ensureFolderInside,
  lookInside,
  NotAPlainFileError,
  openForReplaceInside,
  openInside,
  removeInside,
  segmentsInside,
  serverOwner,
  walkInside,
} from "./contained-file";
import { HostError } from "../errors";
import { uploadMaxBytes } from "../limits";
import { isInsideDir, sanitizeBackupFilename } from "../paths";
import { sizeText } from "../rules/sizes";
import type { BackupComponent } from "../types";

/**
 * The work of a backup: packing a server's folder into an archive, unpacking
 * one into it, and taking an uploaded archive in. Used in the process that
 * asks for it (the host's backups) and in the backup worker, a process of its
 * own built from this same code.
 *
 * A server's folder is reached only through contained-file: a link in it is
 * never followed (it is left out of a backup, and a restore removes it rather
 * than write through it), and on Linux the way down goes through open folder
 * handles, so nothing done to the names meanwhile can lead elsewhere. An
 * archive's own links are not restored.
 *
 * Nothing here loads the Docker client.
 */

// ---------------------------------------------------------------------------
// Component → what it covers (relative to the server's folder)
// ---------------------------------------------------------------------------

export const COMPONENT_DIRS: Record<BackupComponent, string[]> = {
  world: ["world", "world_nether", "world_the_end"],
  config: ["server.properties", "bukkit.yml", "spigot.yml", "paper.yml", "config"],
  mods: ["mods"],
  plugins: ["plugins"],
  datapacks: ["world/datapacks"],
};

/** How far a piece of work is. Every hook is optional. */
export interface ArchiveProgress {
  /** One more file packed, unpacked or converted. */
  onFile?(): void;
  /** Bytes read from a server's files or from an archive. */
  onBytes?(count: number): void;
  /** The work moves on to: converting a .zip, scanning a .tar.gz, handing the files to the game's user. */
  onPhase?(phase: "zip" | "scan" | "ownership"): void;
}

export function assertComponents(components: unknown): asserts components is BackupComponent[] {
  if (
    !Array.isArray(components) ||
    components.some((component) => !Object.hasOwn(COMPONENT_DIRS, component))
  ) {
    throw new HostError("INVALID_NAME", "Not a list of backup components");
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What a backup leaves out without a word: a name that is gone, a link, anything but a plain file. */
function isLeftOut(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return err instanceof NotAPlainFileError || code === "ENOENT" || code === "ENOTDIR";
}

function countBytes(stream: NodeJS.ReadableStream, progress?: ArchiveProgress): void {
  if (progress?.onBytes) stream.on("data", (chunk: Buffer) => progress.onBytes!(chunk.length));
}

/** itzg/minecraft-server runs as UID/GID 1000 — fix ownership after restore */
export async function fixOwnership(dirPath: string): Promise<void> {
  // Remove stale session.lock that would block MC from starting
  const lock = ["world", "session.lock"];
  const seen = await lookInside(dirPath, lock).catch(() => null);
  if (seen && seen.kind !== "folder") await removeInside(dirPath, lock).catch(() => {});

  try {
    await promisify(execFile)("chown", ["-R", "1000:1000", dirPath]);
  } catch {
    // chown may not be available (e.g., on Windows dev), ignore silently
  }
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------

/**
 * Adds one plain file of the server's folder. What is not one (a link, or a
 * file that is gone by now) is left out. A file that cannot be read to the
 * end ends the backup: an archive with half a file in it is no backup.
 */
async function addFileToTar(
  pack: tar.Pack,
  serverDir: string,
  segments: readonly string[],
  progress?: ArchiveProgress,
): Promise<number> {
  let opened;
  try {
    opened = await openInside(serverDir, segments, "read");
  } catch (err) {
    // A link, a pipe, or a file that is gone by now is left out; a file that
    // is there and cannot be opened ends the backup.
    if (isLeftOut(err)) return 0;
    throw new Error(`Could not read ${segments.join("/")}: ${messageOf(err)}`);
  }
  if (!opened) return 0;

  const handle = opened.handle;
  try {
    const { size, mtime } = await handle.stat();
    progress?.onFile?.();
    await new Promise<void>((resolve, reject) => {
      // Names in an archive have forward slashes, on every system.
      const entryStream = pack.entry({ name: segments.join("/"), size, mtime }, (err) =>
        err ? reject(err) : resolve(),
      );
      // Read through the file that was checked, not through its name again.
      const source = handle.createReadStream();
      countBytes(source, progress);
      // The backup ends with the message below (see packArchive), not this one.
      source.on("error", reject);
      source.pipe(entryStream);
    });
    return size;
  } catch (err) {
    throw new Error(`Could not read ${segments.join("/")}: ${messageOf(err)}`);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Adds what a component names: a folder with all that is in it, or a single
 * file. A link is not followed, neither in place of the folder or file nor
 * anywhere below.
 */
async function addToTar(
  pack: tar.Pack,
  serverDir: string,
  segments: readonly string[],
  progress?: ArchiveProgress,
): Promise<number> {
  const seen = await lookInside(serverDir, segments).catch((err) => {
    if (isLeftOut(err)) return null;
    throw new Error(`Could not read ${segments.join("/")}: ${messageOf(err)}`);
  });
  if (seen?.kind === "file") return addFileToTar(pack, serverDir, segments, progress);
  if (seen?.kind !== "folder") return 0;

  let totalSize = 0;
  // A folder below that cannot be read ends the backup too.
  for await (const entry of walkInside(serverDir, segments, { strict: true })) {
    if (entry.kind === "file") {
      totalSize += await addFileToTar(pack, serverDir, entry.segments, progress);
    }
  }
  return totalSize;
}

/**
 * Packs the chosen components of `serverDir` into the .tar.gz `archivePath`
 * (whose folder must exist) and says how large the archive is and the
 * SHA-256 (hex) of its bytes, as they were written. A failure leaves no
 * archive.
 */
export async function packArchive(
  serverDir: string,
  archivePath: string,
  components: BackupComponent[],
  progress?: ArchiveProgress,
): Promise<{ size: number; sha256: string }> {
  assertComponents(components);
  const pack = tar.pack();
  const addAll = async () => {
    for (const component of components) {
      for (const rel of COMPONENT_DIRS[component]) {
        await addToTar(pack, serverDir, rel.split("/"), progress);
      }
    }
    pack.finalize();
  };

  // Packed, hashed and written at the same time: the archive is not held in
  // memory, nor read again for its checksum.
  const hash = createHash("sha256");
  const hashed = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const written = pipeline(pack, createGzip(), hashed, createWriteStream(archivePath));
  try {
    await Promise.all([addAll(), written]);
  } catch (err) {
    // Half an archive is none: it goes, and so does what still writes it.
    // (Without the error: the pack's open entry would throw it again.)
    pack.destroy();
    await written.catch(() => {});
    await rm(archivePath, { force: true });
    throw err;
  }
  return { size: (await stat(archivePath)).size, sha256: hash.digest("hex") };
}

// ---------------------------------------------------------------------------
// Reading an archive
// ---------------------------------------------------------------------------

/**
 * The most a long header of a tar may hold (a PAX header, a GNU long name):
 * tar-stream holds one whole before it reads on. A name takes a few KiB.
 */
export const TAR_LONG_HEADER_MAX_BYTES = 1024 * 1024;

const LONG_HEADERS = new Set(["gnu-long-path", "gnu-long-link-path", "pax-global-header", "pax-header"]);

/** The padding after `size` bytes of a tar, up to its next 512-byte block. */
const padding = (size: number) => (size % 512 === 0 ? 0 : 512 - (size % 512));

/**
 * A stream in front of tar-stream's extract that reads the headers of the
 * tar as it does (its own header reader, the same PAX sizes) and fails the
 * walk at a long header of more than `max` bytes, before tar-stream would
 * hold it whole. Where tar-stream will fail itself (a header it cannot
 * read), the rest passes unlooked-at.
 */
function longHeaderCap(max = TAR_LONG_HEADER_MAX_BYTES): Transform {
  let header = Buffer.alloc(0);
  /** Bytes of an entry's data, and padding, to pass by. */
  let skip = 0;
  /** A long header being read: its type, what is left of it, and what has come. */
  let long: { type: string; left: number; size: number; parts: Buffer[] } | null = null;
  let pax: Record<string, string> | null = null;
  let paxGlobal: Record<string, string> | null = null;
  let blind = false;

  const unreadable = (what: string) => new Error(`The archive cannot be read: ${what}`);

  function endLong(): void {
    const done = long!;
    long = null;
    skip = padding(done.size);
    const body = Buffer.concat(done.parts);
    try {
      if (done.type === "pax-global-header") paxGlobal = decodePax(body);
      else if (done.type === "pax-header") pax = paxGlobal === null ? decodePax(body) : { ...paxGlobal, ...decodePax(body) };
    } catch {
      blind = true;
    }
  }

  /** Reads one header block; an error is the walk's end. */
  function onHeader(block: Buffer): Error | null {
    let decoded;
    try {
      decoded = decodeTarHeader(block, "utf-8", false);
    } catch {
      blind = true;
      return null;
    }
    if (decoded === null) return null;
    if (LONG_HEADERS.has(decoded.type)) {
      if (!Number.isSafeInteger(decoded.size) || decoded.size < 0) return unreadable("a header of no readable size");
      if (decoded.size > max) return unreadable(`a header of more than ${max} bytes`);
      // tar-stream reads past an empty one at another place than here (it
      // takes the padding of the next entry for one), and no writer makes one.
      if (decoded.size === 0) return unreadable("an empty long header");
      long = { type: decoded.type, left: decoded.size, size: decoded.size, parts: [] };
      return null;
    }
    let size = decoded.size;
    if (pax) {
      if (pax.size) size = parseInt(pax.size, 10);
      pax = null;
    }
    if (!Number.isSafeInteger(size) || size < 0) return unreadable("an entry of no readable size");
    skip = size === 0 || decoded.type === "directory" ? 0 : size + padding(size);
    return null;
  }

  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let at = 0;
      while (at < chunk.length && !blind) {
        if (skip > 0) {
          const n = Math.min(skip, chunk.length - at);
          skip -= n;
          at += n;
        } else if (long) {
          const n = Math.min(long.left, chunk.length - at);
          long.parts.push(Buffer.from(chunk.subarray(at, at + n)));
          long.left -= n;
          at += n;
          if (long.left === 0) endLong();
        } else {
          const n = Math.min(512 - header.length, chunk.length - at);
          header = Buffer.concat([header, chunk.subarray(at, at + n)]);
          at += n;
          if (header.length === 512) {
            const block = header;
            header = Buffer.alloc(0);
            const err = onHeader(block);
            if (err) return done(err);
          }
        }
      }
      done(null, chunk);
    },
  });
}

/** Reads through a .tar.gz and hands every entry to `onEntry`, which decides what becomes of it. */
export function walkArchive(
  archivePath: string,
  onEntry: (
    header: tar.Headers,
    stream: NodeJS.ReadableStream,
    next: () => void,
    fail: (err: unknown) => void,
  ) => void,
  progress?: ArchiveProgress,
): Promise<void> {
  return new Promise<void>((resolve, settleWithError) => {
    const extract = tar.extract();
    const source = createReadStream(archivePath);
    const gunzip = createGunzip();
    // No long header is held whole past TAR_LONG_HEADER_MAX_BYTES.
    const headers = longHeaderCap();
    countBytes(source, progress);

    // Whatever fails first ends the walk, and every stream with it: the
    // archive is let go of, not left open until it is collected.
    let settled = false;
    const reject = (err: unknown) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      headers.destroy();
      extract.destroy();
      settleWithError(err);
    };

    extract.on("entry", (header, stream, next) => {
      // An entry ended by the walk's failure fails with it: that failure is
      // the walk's (extract's "error"), not one of a stream no one reads yet.
      stream.on("error", () => {});
      onEntry(header, stream, next, reject);
    });
    extract.on("finish", () => {
      settled = true;
      resolve();
    });
    extract.on("error", reject);
    source.on("error", reject);
    gunzip.on("error", reject);
    headers.on("error", reject);
    source.pipe(gunzip).pipe(headers).pipe(extract);
  });
}

/**
 * Where an archive entry's name leads, inside the server's folder, with
 * forward slashes: "./world/a" and "world/./a" are "world/a", and
 * "world/../plugins/x" is "plugins/x". Null for a name that leads out of the
 * folder or to the folder itself. Everything about an entry (which component
 * it belongs to, where it is written) goes by this name, never the raw one.
 */
export function entryName(raw: string): string | null {
  const name = path.posix.normalize(raw.replace(/\\/g, "/")).replace(/\/+$/, "");
  // A drive letter or a NUL byte leads somewhere else on a host that is not Linux.
  if (/^[a-zA-Z]:/.test(name) || name.includes("\u0000")) return null;
  if (name === "." || name === ".." || name.startsWith("../") || path.posix.isAbsolute(name)) {
    return null;
  }
  return name;
}

export function componentOf(entryPath: string): BackupComponent | null {
  for (const [component, dirs] of Object.entries(COMPONENT_DIRS)) {
    if (dirs.some((d) => entryPath.startsWith(d + "/") || entryPath === d)) {
      return component as BackupComponent;
    }
  }
  return null;
}

function detectComponentsFromPaths(paths: string[]): BackupComponent[] {
  const found = new Set<BackupComponent>();
  for (const entryPath of paths) {
    const component = componentOf(entryPath);
    if (component) found.add(component);
  }
  return [...found];
}

// ---------------------------------------------------------------------------
// Unpacking
// ---------------------------------------------------------------------------

/** A link in the server's folder makes way for what the archive holds there. */
const MAKE_WAY = { replaceLinks: true };

/** Whether an entry's name is of `components` (all of them without any). */
function wantedFor(components?: BackupComponent[]): (name: string) => boolean {
  if (!components) return () => true;
  assertComponents(components);
  // Folders, and exact matches for single files like server.properties.
  const allowed = components.flatMap((component) => COMPONENT_DIRS[component]);
  return (name) => allowed.some((d) => name === d || name.startsWith(d + "/"));
}

/**
 * Where a restore puts an archive's entry in `serverDir`, as segments, and
 * whether it is a folder; null for an entry it leaves out: one that would
 * land outside or on the folder itself, one `wanted` does not take, and
 * everything that is neither a file nor a folder.
 */
function restoredEntry(
  serverDir: string,
  header: tar.Headers,
  wanted: (name: string) => boolean,
): { segments: string[]; isFolder: boolean } | null {
  const name = entryName(header.name);
  const destPath = name === null ? null : path.resolve(serverDir, ...name.split("/"));
  const isFolder = header.type === "directory";
  const isFile = header.type === "file" || header.type === "contiguous-file";
  if (
    name === null ||
    destPath === null ||
    !isInsideDir(serverDir, destPath) ||
    destPath === path.resolve(serverDir) ||
    !wanted(name) ||
    !(isFolder || isFile)
  ) {
    return null;
  }
  return { segments: segmentsInside(serverDir, destPath), isFolder };
}

/** The least a block of a file system is counted as: what a file takes on its disk is counted in whole ones. */
const BLOCK_BYTES = 4096;

/** What a restore makes on a disk: bytes, and files and folders, each an inode. */
export interface RestoreGrowth {
  bytes: number;
  inodes: number;
}

/**
 * The disk a restore unpacks to, as restoreGrowth counts it: its block (at
 * least BLOCK_BYTES), and whether what a file there takes is freed when it is
 * written over. On a copy-on-write file system (btrfs, XFS, ZFS) it may not
 * be (a reflinked copy, compression): `gross` counts every file whole.
 */
export interface RestoreDisk {
  block: number;
  gross: boolean;
}

/** How much of an archive a restore takes: entries it unpacks, folders deep, and the names of the folders it makes. */
export interface RestoreLimits {
  entries: number;
  depth: number;
  folderNameBytes: number;
}

export const RESTORE_LIMITS: RestoreLimits = {
  entries: 200_000,
  depth: 64,
  folderNameBytes: 64 * 1024 * 1024,
};

/**
 * What unpackArchive adds to the disk when it unpacks the .tar.gz
 * `archivePath` into `serverDir` (all of it, or the entries of
 * `components`), read from the archive itself, not from anything said about
 * it:
 *
 * - each file it writes, in whole blocks, from its header, before a byte of
 *   it is read; one block at least, and an inode, where there is no file of
 *   that name; less what a plain file of that name takes there now, as it is
 *   written over (not on a disk that counts `gross`);
 * - a block and an inode for each folder that is not there, the folders an
 *   entry's path makes on its way (implied) as well as those the archive
 *   names.
 *
 * Nothing is read through a link in the server's folder: what is behind one
 * counts as nothing there. More entries than `limits.entries`, a path deeper
 * than `limits.depth` folders, or more folder names than they may hold, are
 * refused: what is counted stays bounded. `fits` is asked with the total after
 * each entry's header, before its bytes are read, and with what of it a disk
 * that does not count `gross` would not need (the blocks the files it writes
 * over take now); once it says no, the archive is not read further and
 * `refused()` is thrown.
 */
export async function restoreGrowth(
  archivePath: string,
  serverDir: string,
  components: BackupComponent[] | undefined,
  disk: RestoreDisk,
  fits: (growth: RestoreGrowth, writtenOver: number) => boolean,
  refused: () => Error,
  progress?: ArchiveProgress,
  limits: RestoreLimits = RESTORE_LIMITS,
): Promise<RestoreGrowth> {
  const wanted = wantedFor(components);
  const block = Math.max(BLOCK_BYTES, Number.isSafeInteger(disk.block) ? disk.block : 0);
  const inBlocks = (bytes: number) => Math.ceil(bytes / block) * block;
  const growth: RestoreGrowth = { bytes: 0, inodes: 0 };
  /** What of growth.bytes the files written over take now, on a disk that counts `gross`. */
  let writtenOver = 0;
  let entries = 0;
  /** Folders seen on the way, by their path: whether each is there on the disk. */
  const folders = new Map<string, boolean>();
  let folderNameBytes = 0;

  /** Counts the folders on the way to `segments` (and the folder itself, with `itself`) that are not there. */
  async function countFolders(segments: string[], itself: boolean): Promise<void> {
    const last = itself ? segments.length : segments.length - 1;
    // The deepest folder seen already: the ones above it are counted.
    let known = last;
    while (known > 0 && !folders.has(segments.slice(0, known).join("/"))) known--;
    let parentThere = known === 0 ? true : folders.get(segments.slice(0, known).join("/"))!;
    for (let depth = known + 1; depth <= last; depth++) {
      const key = segments.slice(0, depth).join("/");
      folderNameBytes += key.length;
      if (folders.size >= limits.entries || folderNameBytes > limits.folderNameBytes) {
        throw new Error("The backup makes more folders than a restore takes; it is not restored");
      }
      // Below a folder that is not there, nothing is.
      const there = parentThere
        ? (await lookInside(serverDir, segments.slice(0, depth)).catch(() => null))?.kind === "folder"
        : false;
      folders.set(key, there);
      if (!there) {
        growth.bytes += block;
        growth.inodes += 1;
      }
      parentThere = there;
    }
  }

  await walkArchive(
    archivePath,
    (header, stream, next, fail) => {
      const counted = async () => {
        const entry = restoredEntry(serverDir, header, wanted);
        if (!entry) return;
        if (++entries > limits.entries) {
          throw new Error(`The backup holds more than ${limits.entries} entries; it is not restored`);
        }
        if (entry.segments.length > limits.depth) {
          throw new Error(`The backup holds a path deeper than ${limits.depth} folders; it is not restored`);
        }
        await countFolders(entry.segments, entry.isFolder);
        if (!entry.isFolder) {
          const size = Number(header.size);
          if (!Number.isSafeInteger(size) || size < 0) throw new Error("The backup holds an entry of no readable size");
          const seen = await lookInside(serverDir, entry.segments).catch(() => null);
          if (seen?.kind === "file") {
            const net = Math.max(0, inBlocks(size) - takenOnDisk(seen.stats, inBlocks));
            if (disk.gross) {
              const gross = Math.max(block, inBlocks(size));
              growth.bytes += gross;
              writtenOver += Math.max(0, gross - net);
            } else {
              growth.bytes += net;
            }
          } else {
            // A file that is not there takes a block and an inode, empty or not.
            growth.bytes += Math.max(block, inBlocks(size));
            growth.inodes += 1;
          }
        }
        if (!fits(growth, writtenOver)) throw refused();
      };
      // Counted from the header: an entry that does not fit is never inflated.
      // Its bytes are then read past; a folder's are none, whatever it says.
      counted().then(() => {
        stream.resume();
        next();
      }, fail);
    },
    progress,
  );
  return growth;
}

/**
 * What a plain file takes on its disk: its blocks (a sparse file takes less
 * than its size), or its size in whole blocks where the system does not say
 * (Windows).
 */
function takenOnDisk(stats: Stats, inBlocks: (bytes: number) => number): number {
  const blocks = Number(stats.blocks);
  return Number.isFinite(blocks) && blocks >= 0 ? blocks * 512 : inBlocks(Number(stats.size) || 0);
}

/**
 * Unpacks the .tar.gz `archivePath` into `serverDir`: all of it, or only the
 * entries of `components`. An entry that would land outside is left out, and
 * so is everything that is neither a file nor a folder: a link in an archive
 * is never made. Nothing is written through a link that is in the server's
 * folder. Then the files are handed to the game's user.
 */
export async function unpackArchive(
  archivePath: string,
  serverDir: string,
  components?: BackupComponent[],
  progress?: ArchiveProgress,
): Promise<void> {
  const wanted = wantedFor(components);

  // What the restore makes is the game's as it is made, through its handle:
  // fixOwnership's `chown -R` afterwards is not all there is.
  const making = { ...MAKE_WAY, owner: await serverOwner(serverDir) };

  await walkArchive(
    archivePath,
    (header, stream, next, fail) => {
      const entry = restoredEntry(serverDir, header, wanted);
      if (!entry) {
        stream.resume();
        next();
        return;
      }

      progress?.onFile?.();
      const { segments, isFolder } = entry;

      if (isFolder) {
        ensureFolderInside(serverDir, segments, making).then(() => {
          stream.resume();
          next();
        }, fail);
      } else {
        openForReplaceInside(serverDir, segments, making).then((handle) => {
          const ws = handle.createWriteStream();
          stream.pipe(ws);
          ws.on("finish", next);
          ws.on("error", fail);
        }, fail);
      }
    },
    progress,
  );

  progress?.onPhase?.("ownership");
  await fixOwnership(serverDir);
}

// ---------------------------------------------------------------------------
// ZIP handling — fully streaming via yauzl (no memory buffering)
// ---------------------------------------------------------------------------

async function isZipFile(filePath: string): Promise<boolean> {
  const fh = await fsOpen(filePath, "r");
  try {
    const buf = Buffer.alloc(4);
    await fh.read(buf, 0, 4, 0);
    return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  } finally {
    await fh.close();
  }
}

/** The most entries a zip may hold, folders included. */
export const ZIP_MAX_ENTRIES = 200_000;

/**
 * A zip refused for what it holds: too many entries, too much unpacked, no
 * world. Its text is meant for the user; another try with the same zip ends
 * the same way. `code`, where there is one, names the refusal for the
 * browser, which says it in the user's language, and `limit` the bytes it
 * names (ZIP_TOO_LARGE).
 */
export class ZipRefused extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly limit?: number,
  ) {
    super(message);
  }
}

export const ZIP_OVERLAP_TEXT = "The zip's entries overlap; it is refused";

const tooManyEntries = () => new ZipRefused(`The zip holds more than ${ZIP_MAX_ENTRIES} entries`, "ZIP_ENTRIES");
/** A zip whose entries unpack to more than the upload limit, `max`. */
const unpacksTooMuch = (max: number) =>
  new ZipRefused(`The zip unpacks to more than ${sizeText(max)}`, "ZIP_TOO_LARGE", max);
/**
 * A zip whose archive grows past the room its directory asked for: its
 * entries hold more than their sizes say. The room is no limit a user knows,
 * so it is not named.
 */
const sizesUntrue = () => new ZipRefused("The zip holds more than its directory says; it is refused", "ZIP_SIZE_MISMATCH");

/** An entry whose mode, kept in the high bits of its attributes, says it is a link. */
function isZipLink(entry: yauzl.Entry): boolean {
  return ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000;
}

/**
 * The checked name of a zip entry that is converted, or null for one that is
 * not: a folder (tar-stream makes those itself), a link, or a name that leads
 * out of the server's folder.
 */
function convertedName(entry: yauzl.Entry): string | null {
  return /[\\/]$/.test(entry.fileName) || isZipLink(entry) ? null : entryName(entry.fileName);
}

/** What a zip's conversion keeps, as its directory says. */
export interface ZipContents {
  /** Bytes the kept entries unpack to. */
  bytes: number;
  /** How many entries are kept. */
  entries: number;
  /** Bytes of the kept entries' names in the archive. */
  nameBytes: number;
  /** Bytes of the zip itself. */
  zipBytes: number;
}

/**
 * The most bytes a .tar.gz of these contents takes: the data, a header and
 * its padding for each entry (about 1 KiB, and a long name besides), and what
 * gzip adds to data that does not compress.
 */
export function tarGzRoom(contents: Pick<ZipContents, "bytes" | "entries" | "nameBytes">): number {
  const raw = contents.bytes + contents.nameBytes + contents.entries * 1024;
  return raw + Math.ceil(raw / 1024) + 64 * 1024;
}

/** The bytes of an entry's own header in the zip, before its name. */
const LOCAL_HEADER_BYTES = 30;

/**
 * Whether two entries share bytes, or an entry reaches into the zip's
 * directory, which starts at `directoryAt`. `starts` are where the entries
 * are; `ends` where each ends at the least (its header's extra field is not
 * known from the directory, and is not counted).
 */
function entriesOverlap(starts: number[], ends: number[], directoryAt: number): boolean {
  const order = Array.from(starts.keys()).sort((a, b) => starts[a] - starts[b]);
  for (let i = 0; i < order.length; i++) {
    const next = i + 1 < order.length ? starts[order[i + 1]] : directoryAt;
    if (ends[order[i]] > next) return true;
  }
  return false;
}

/**
 * The most bytes the names of a zip's entries may take in all: the names are
 * held while the zip is converted, its directory read only once. A world of
 * ZIP_MAX_ENTRIES files with names of 300 bytes each takes less.
 */
export const ZIP_NAMES_MAX_BYTES = 64 * 1024 * 1024;

const namesTooLong = () =>
  new ZipRefused("The names of the zip's entries are too long altogether; it is refused", "ZIP_NAMES");

/**
 * An entry of a zip as its directory says it, with only what its conversion
 * needs: its checked name (see convertedName), and where and how its data
 * is. The zip reader reads its data from this as from its own entries.
 */
class ZipRecord {
  constructor(
    readonly name: string,
    readonly relativeOffsetOfLocalHeader: number,
    readonly compressedSize: number,
    readonly uncompressedSize: number,
    readonly compressionMethod: number,
    readonly generalPurposeBitFlag: number,
    readonly mtime: number,
  ) {}

  isEncrypted(): boolean {
    return (this.generalPurposeBitFlag & 0x1) !== 0;
  }

  isCompressed(): boolean {
    return this.compressionMethod === 8;
  }
}

/** The directory of a zip, read once: the entries a conversion may keep, and the world's level.dat. */
interface ZipDirectory {
  /** The entries that are converted (no folder, no link, no name that leads out), in the zip's order. */
  records: ZipRecord[];
  /** The level.dat a world is laid out by (see worldLayout), or null. */
  level: string | null;
  zipBytes: number;
}

/**
 * Opens the zip once, for `work`, and closes it when `work` has ended,
 * whatever came of it. A zip with more than ZIP_MAX_ENTRIES entries is
 * refused before anything of it is read.
 */
function withZip<T>(zipPath: string, work: (zipfile: yauzl.ZipFile) => Promise<T>): Promise<T> {
  return new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err || !zipfile) return reject(err ?? new Error("Failed to open ZIP"));
      if (zipfile.entryCount > ZIP_MAX_ENTRIES) {
        zipfile.close();
        return reject(tooManyEntries());
      }
      resolve(zipfile);
    });
  }).then((zipfile) => {
    // An error of the reader after the work has ended has nowhere to go.
    zipfile.on("error", () => {});
    return work(zipfile).finally(() => zipfile.close());
  });
}

/**
 * Reads the directory of the open zip, and no entry's data. Refuses a zip
 * with more than ZIP_MAX_ENTRIES entries, one whose names take more than
 * ZIP_NAMES_MAX_BYTES, and one whose entries share bytes: the zip reader does
 * not see that, and each entry would be unpacked from the same bytes again.
 */
function readZipDirectory(zipfile: yauzl.ZipFile): Promise<ZipDirectory> {
  return new Promise((resolve, reject) => {
    // The reader starts at the directory: where it is, before an entry is read.
    const cursor = (zipfile as unknown as { readEntryCursor?: unknown }).readEntryCursor;
    const directoryAt = typeof cursor === "number" ? cursor : zipfile.fileSize;
    const read: ZipDirectory = { records: [], level: null, zipBytes: zipfile.fileSize };
    const starts: number[] = [];
    const ends: number[] = [];
    let nameBytes = 0;

    let failed = false;
    const fail = (cause: unknown) => {
      if (failed) return;
      failed = true;
      zipfile.removeAllListeners("entry");
      zipfile.removeAllListeners("end");
      reject(cause);
    };

    zipfile.on("entry", (entry: yauzl.Entry) => {
      // Nothing thrown here may escape into yauzl's callback.
      try {
        if (starts.length >= ZIP_MAX_ENTRIES) return fail(tooManyEntries());
        const at = entry.relativeOffsetOfLocalHeader;
        starts.push(at);
        ends.push(at + LOCAL_HEADER_BYTES + entry.fileNameLength + entry.compressedSize);
        const name = convertedName(entry);
        if (name !== null) {
          nameBytes += Buffer.byteLength(name);
          if (nameBytes > ZIP_NAMES_MAX_BYTES) return fail(namesTooLong());
          read.records.push(
            new ZipRecord(
              name,
              at,
              entry.compressedSize,
              entry.uncompressedSize,
              entry.compressionMethod,
              entry.generalPurposeBitFlag,
              entry.getLastModDate().getTime(),
            ),
          );
          if (isLevelDat(name) && (read.level === null || comesBefore(name, read.level))) read.level = name;
        }
        zipfile.readEntry();
      } catch (err) {
        fail(err);
      }
    });
    zipfile.once("end", () => {
      if (failed) return;
      zipfile.removeAllListeners("entry");
      if (entriesOverlap(starts, ends, directoryAt)) return fail(new ZipRefused(ZIP_OVERLAP_TEXT, "ZIP_OVERLAP"));
      resolve(read);
    });
    zipfile.once("error", fail);
    zipfile.readEntry();
  });
}

/** An entry that is kept, under its name in the archive. */
interface KeptRecord {
  record: ZipRecord;
  name: string;
}

/**
 * The entries a conversion with `rename` keeps, under the names it gives them
 * (checked again: one that leads out, or null, is left out), and what they
 * unpack to. Refuses entries that unpack to more than the upload limit.
 */
function keptBy(
  directory: ZipDirectory,
  rename: (name: string) => string | null,
): { kept: KeptRecord[]; contents: ZipContents } {
  const maxBytes = uploadMaxBytes();
  const kept: KeptRecord[] = [];
  const contents: ZipContents = { bytes: 0, entries: 0, nameBytes: 0, zipBytes: directory.zipBytes };
  for (const record of directory.records) {
    const renamed = rename(record.name);
    const name = renamed === null ? null : entryName(renamed);
    if (name === null) continue;
    contents.bytes += record.uncompressedSize;
    contents.entries++;
    contents.nameBytes += Buffer.byteLength(name);
    if (contents.bytes > maxBytes) throw unpacksTooMuch(maxBytes);
    kept.push({ record, name });
  }
  return { kept, contents };
}

/** How large the archive of an import may grow: as much as an upload may unpack to, with the archive's overhead. */
function importRoom(contents: ZipContents): number {
  return tarGzRoom({ ...contents, bytes: uploadMaxBytes() });
}

/**
 * Stream-convert a ZIP file on disk to a tar.gz file on disk.
 * Uses yauzl (random-access, one entry at a time) so memory stays low
 * even for multi-GB archives.
 *
 * The zip is opened once, and its directory read once, first: nothing is
 * written for a zip with more than ZIP_MAX_ENTRIES entries, one whose
 * entries unpack to more than the upload limit, or one whose entries share
 * bytes. Links are left out. `rename` maps each entry's checked name to its
 * name in the archive; null leaves the entry out. What it returns is checked
 * again, so it can never lead out. `admit` is told what the archive will hold
 * before anything is written; it may refuse (it throws), and says how many
 * bytes the archive may take at most: one that grows past them is stopped and
 * removed. By default that is what an import may take.
 *
 * The output is a new file: if anything is at `tarGzPath` already (a link
 * too), the conversion fails and leaves it as it is. The partial output is
 * removed on every other failure.
 */
export async function convertZipToTarGz(
  zipPath: string,
  tarGzPath: string,
  progress?: ArchiveProgress,
  rename: (name: string) => string | null = (name) => name,
  admit: (contents: ZipContents) => number | Promise<number> = importRoom,
): Promise<string[]> {
  return withZip(zipPath, async (zipfile) => {
    const { kept, contents } = keptBy(await readZipDirectory(zipfile), rename);
    const limit = await admit(contents);
    return writeTarGz(zipfile, kept, tarGzPath, progress, limit);
  });
}

/** The conversion itself (see convertZipToTarGz): the kept entries of the open zip, into an archive of at most `limit` bytes. */
function writeTarGz(
  zipfile: yauzl.ZipFile,
  kept: KeptRecord[],
  tarGzPath: string,
  progress: ArchiveProgress | undefined,
  limit: number,
): Promise<string[]> {
  return new Promise((resolve, settleWithError) => {
    const entryPaths: string[] = [];
    const pack = tar.pack();
    const gzip = createGzip();
    // What is written is counted: an archive past its limit is stopped.
    let written = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        written += chunk.length;
        if (written > limit) done(sizesUntrue());
        else done(null, chunk);
      },
    });
    // Made anew: nothing that is there already is written to or through.
    const output = createWriteStream(tarGzPath, { flags: "wx" });
    let made = false;
    output.once("open", () => (made = true));

    // Whatever fails first ends the conversion, and every stream with it, so
    // the promise settles and no file stays open.
    let failed = false;
    let reading: import("node:stream").Readable | null = null;
    const reject = (cause: unknown) => {
      if (failed) return;
      failed = true;
      pack.destroy();
      gzip.destroy();
      counted.destroy();
      reading?.destroy();
      output.destroy();
      // The partial file goes once its stream is closed; if it cannot go, the
      // failure is still told. A file this did not make is not removed.
      output.once("close", () => {
        void (made ? rm(tarGzPath, { force: true }) : Promise.resolve())
          .catch(() => undefined)
          .then(() => settleWithError(cause));
      });
    };

    pack.pipe(gzip).pipe(counted).pipe(output);
    pack.on("error", reject);
    gzip.on("error", reject);
    counted.on("error", reject);
    output.on("error", reject);
    zipfile.on("error", reject);
    output.on("finish", () => {
      if (!failed) resolve(entryPaths);
    });

    let at = 0;
    const next = () => {
      if (failed) return;
      if (at === kept.length) {
        pack.finalize();
        return;
      }
      const { record, name } = kept[at++];
      entryPaths.push(name);
      progress?.onFile?.();
      // The reader takes the record as it takes its own entries; it may throw for one it cannot read.
      try {
        read(record, name);
      } catch (err) {
        reject(err);
      }
    };
    const read = (record: ZipRecord, name: string) => {
      zipfile.openReadStream(record as unknown as yauzl.Entry, (err, readStream) => {
        if (failed) return;
        if (err || !readStream) return reject(err ?? new Error("Failed to read ZIP entry"));

        const tarEntry = pack.entry({ name, size: record.uncompressedSize, mtime: new Date(record.mtime) }, (err) => {
          if (err) return reject(err);
          next();
        });

        reading = readStream;
        readStream.on("error", reject);
        countBytes(readStream, progress);
        readStream.pipe(tarEntry);
      });
    };
    next();
  });
}

// ---------------------------------------------------------------------------
// A world zip
// ---------------------------------------------------------------------------

export const NO_WORLD_IN_ZIP = "The zip holds no Minecraft world (no level.dat)";
/** What a zip the zip reader cannot read is said as, before the reader's own words. */
export const WORLD_ZIP_UNREADABLE = "The zip could not be read as a world";

/** What macOS adds to a zip beside what was zipped: never part of a world. */
function isMacMetadata(name: string): boolean {
  return name.split("/").includes("__MACOSX");
}

function isLevelDat(name: string): boolean {
  return (name === "level.dat" || name.endsWith("/level.dat")) && !isMacMetadata(name);
}

/** Whether level.dat `a` comes before `b`: fewer path segments first, then sort order. */
function comesBefore(a: string, b: string): boolean {
  const depthA = a.split("/").length;
  const depthB = b.split("/").length;
  return depthA !== depthB ? depthA < depthB : a < b;
}

/** The folder a name is in; "" for the top. */
function parentOf(name: string): string {
  const cut = name.lastIndexOf("/");
  return cut === -1 ? "" : name.slice(0, cut);
}

/**
 * How a world zip is laid out as a server's world. `names` are the zip's
 * checked entry names (see entryName); the answer maps each such name to its
 * name in the server's folder, or to null to leave it out. Null when the zip
 * holds no world.
 *
 * The world is where the level.dat with the fewest path segments is (of two
 * equally deep, the first in sort order). In a folder named `world` it is a
 * server's layout, maybe in one top folder: `world/`, `world_nether/` and
 * `world_the_end/` beside it are kept as they are. Anywhere else it is a
 * single-player save: its folder becomes `world/`, with DIM-1 and DIM1 inside.
 * Everything else (other folders, `__MACOSX/`, a server.properties beside the
 * world) is left out. Names go as they are written: `World/` is not `world/`.
 */
export function worldLayout(names: string[]): ((name: string) => string | null) | null {
  let level: string | null = null;
  for (const name of names) {
    if (isLevelDat(name) && (level === null || comesBefore(name, level))) level = name;
  }
  if (level === null) return null;

  const prefix = parentOf(level);
  if (prefix.slice(prefix.lastIndexOf("/") + 1) === "world") {
    const base = parentOf(prefix);
    const strip = base === "" ? "" : `${base}/`;
    return (name) => {
      if (!name.startsWith(strip) || isMacMetadata(name)) return null;
      const rest = name.slice(strip.length);
      return COMPONENT_DIRS.world.some((folder) => rest.startsWith(`${folder}/`)) ? rest : null;
    };
  }
  const under = prefix === "" ? "" : `${prefix}/`;
  return (name) =>
    name.startsWith(under) && !isMacMetadata(name) ? `world/${name.slice(under.length)}` : null;
}

/**
 * The most a world may unpack to for a zip of `zipBytes`: four times the zip,
 * and 64 MiB. A world is compressed already (its region files, its gzipped
 * .dat files), and unpacks to little more than its zip.
 */
export function worldUnpackLimit(zipBytes: number): number {
  return 4 * zipBytes + 64 * 1024 * 1024;
}

export const WORLD_RATIO_TEXT = "The world unpacks to far more than its zip; it is refused";

/** A world zip as it was converted. */
export interface WorldConversion {
  /** The names written into the archive. */
  names: string[];
  /** The bytes the world unpacks to: the entries of the zip it keeps. */
  unpacked: number;
}

/**
 * Converts the world zip `zipPath` into the new .tar.gz `tarGzPath`, laid out
 * as a server's world (see worldLayout), with the limits and checks of
 * convertZipToTarGz. The zip is opened once, and its directory read once,
 * for all of it. A zip without a world fails with NO_WORLD_IN_ZIP, and one
 * whose world unpacks to more than worldUnpackLimit with WORLD_RATIO_TEXT,
 * before anything is written. `room` is asked, then, whether the archive's
 * disk has room for the bytes the archive may take (the world, and a header
 * for each of its entries); it throws when not. The archive may not grow past
 * them.
 */
export async function convertWorldZip(
  zipPath: string,
  tarGzPath: string,
  progress?: ArchiveProgress,
  room?: (bytes: number) => Promise<void>,
): Promise<WorldConversion> {
  return withZip(zipPath, async (zipfile) => {
    const directory = await readZipDirectory(zipfile);
    const level = directory.level;
    const layout = worldLayout(level === null ? [] : [level]);
    if (!layout || level === null) throw new ZipRefused(NO_WORLD_IN_ZIP, "NO_WORLD");
    progress?.onPhase?.("zip");
    const { kept, contents: world } = keptBy(directory, layout);
    // Laid out by its level.dat, the world holds it.
    const levelInWorld = layout(level);
    if (levelInWorld === null || !kept.some((entry) => entry.name === levelInWorld)) {
      throw new ZipRefused(NO_WORLD_IN_ZIP, "NO_WORLD");
    }
    if (world.bytes > worldUnpackLimit(world.zipBytes)) throw new ZipRefused(WORLD_RATIO_TEXT, "WORLD_RATIO");
    const bytes = tarGzRoom(world);
    await room?.(bytes);
    const names = await writeTarGz(zipfile, kept, tarGzPath, progress, bytes);
    return { names, unpacked: world.bytes };
  });
}

// ---------------------------------------------------------------------------
// Importing an uploaded archive
// ---------------------------------------------------------------------------

export interface StoredImport {
  /** Where it is on disk now. */
  file: string;
  size: number;
  storedFilename: string;
  components: BackupComponent[];
}

/**
 * Takes the uploaded file `staged` (inside `importDir`, checked by the
 * caller) into `importDir` under a name made from `requestedFilename`. A .zip
 * is converted to .tar.gz. The archive is read whole before it gets its name;
 * one that cannot be read is not kept, and neither is the upload it came from.
 */
export async function importStagedArchive(
  importDir: string,
  staged: string,
  requestedFilename: unknown,
  progress?: ArchiveProgress,
): Promise<StoredImport> {
  // The name becomes part of the stored path below.
  const filename = sanitizeBackupFilename(requestedFilename);
  await mkdir(importDir, { recursive: true });

  const isZip = await isZipFile(staged);
  const storedFilename = isZip ? filename.replace(/\.zip$/i, ".tar.gz") : filename;
  const finalPath = path.join(importDir, `${Date.now()}-${storedFilename}`);
  // A .zip is converted into this file first; it gets its name once whole.
  const converted = `${finalPath}.part`;
  let entryPaths: string[] = [];

  try {
    if (isZip) {
      progress?.onPhase?.("zip");
      entryPaths = await convertZipToTarGz(staged, converted, progress);
    } else {
      progress?.onPhase?.("scan");
      await walkArchive(
        staged,
        (header, stream, next) => {
          const name = entryName(header.name);
          if (header.type === "file" && name !== null) entryPaths.push(name);
          stream.resume();
          next();
        },
        progress,
      );
    }
  } catch (err) {
    // The conversion removed what it wrote; a file of this name it did not
    // make (another import's, of the same name in the same millisecond) stays.
    await rm(staged, { force: true });
    throw new Error(
      "The uploaded file is not a backup archive that can be read " + `(${messageOf(err)})`,
    );
  }

  if (isZip) {
    await rename(converted, finalPath);
    await rm(staged, { force: true });
  } else {
    await rename(staged, finalPath);
  }

  return {
    file: finalPath,
    size: (await stat(finalPath)).size,
    storedFilename,
    components: detectComponentsFromPaths(entryPaths),
  };
}
