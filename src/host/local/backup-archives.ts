import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open as fsOpen, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import path from "node:path";
import { createGzip, createGunzip } from "node:zlib";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import yauzl from "yauzl";
import {
  ensureFolderInside,
  lookInside,
  NotAPlainFileError,
  openForReplaceInside,
  openInside,
  removeInside,
  segmentsInside,
  walkInside,
} from "./contained-file";
import { HostError } from "../errors";
import { uploadMaxBytes } from "../limits";
import { isInsideDir, sanitizeBackupFilename } from "../paths";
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
    countBytes(source, progress);

    // Whatever fails first ends the walk, and every stream with it: the
    // archive is let go of, not left open until it is collected.
    let settled = false;
    const reject = (err: unknown) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      extract.destroy();
      settleWithError(err);
    };

    extract.on("entry", (header, stream, next) => onEntry(header, stream, next, reject));
    extract.on("finish", () => {
      settled = true;
      resolve();
    });
    extract.on("error", reject);
    source.on("error", reject);
    gunzip.on("error", reject);
    source.pipe(gunzip).pipe(extract);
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
  let wanted: (name: string) => boolean = () => true;
  if (components) {
    assertComponents(components);
    // Folders, and exact matches for single files like server.properties.
    const allowed = components.flatMap((component) => COMPONENT_DIRS[component]);
    wanted = (name) => allowed.some((d) => name === d || name.startsWith(d + "/"));
  }

  await walkArchive(
    archivePath,
    (header, stream, next, fail) => {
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
        stream.resume();
        next();
        return;
      }

      progress?.onFile?.();
      const segments = segmentsInside(serverDir, destPath);

      if (isFolder) {
        ensureFolderInside(serverDir, segments, MAKE_WAY).then(() => {
          stream.resume();
          next();
        }, fail);
      } else {
        openForReplaceInside(serverDir, segments, MAKE_WAY).then((handle) => {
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

/** An entry whose mode, kept in the high bits of its attributes, says it is a link. */
function isZipLink(entry: yauzl.Entry): boolean {
  return ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000;
}

/**
 * Stream-convert a ZIP file on disk to a tar.gz file on disk.
 * Uses yauzl (random-access, one entry at a time) so memory stays low
 * even for multi-GB archives.
 *
 * A zip with more than ZIP_MAX_ENTRIES entries, or one whose entries unpack
 * to more than the upload limit, is refused. Links are left out. `rename`
 * maps each entry's checked name to its name in the archive; null leaves the
 * entry out. What it returns is checked again, so it can never lead out.
 * The partial output is removed on every failure.
 */
export function convertZipToTarGz(
  zipPath: string,
  tarGzPath: string,
  progress?: ArchiveProgress,
  rename: (name: string) => string | null = (name) => name,
): Promise<string[]> {
  return new Promise((resolve, settleWithError) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) return settleWithError(err ?? new Error("Failed to open ZIP"));
      if (zipfile.entryCount > ZIP_MAX_ENTRIES) {
        zipfile.close();
        return settleWithError(new Error(`The zip holds more than ${ZIP_MAX_ENTRIES} entries`));
      }
      const maxBytes = uploadMaxBytes();
      let seen = 0;
      let unpacked = 0;

      const entryPaths: string[] = [];
      const pack = tar.pack();
      const gzip = createGzip();
      const output = createWriteStream(tarGzPath);

      // Whatever fails first ends the conversion, and every stream with it, so
      // the promise settles and no file stays open.
      let failed = false;
      let reading: import("node:stream").Readable | null = null;
      const reject = (cause: unknown) => {
        if (failed) return;
        failed = true;
        zipfile.close();
        pack.destroy();
        gzip.destroy();
        reading?.destroy();
        output.destroy();
        // The partial file goes once its stream is closed; if it cannot go, the failure is still told.
        output.once("close", () => {
          void rm(tarGzPath, { force: true })
            .catch(() => undefined)
            .then(() => settleWithError(cause));
        });
      };

      pack.pipe(gzip).pipe(output);
      pack.on("error", reject);
      gzip.on("error", reject);
      output.on("error", reject);
      output.on("finish", () => {
        if (!failed) resolve(entryPaths);
      });

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        // Nothing thrown here may escape into yauzl's callback.
        try {
          handleEntry(entry);
        } catch (err) {
          reject(err);
        }
      });

      const handleEntry = (entry: yauzl.Entry) => {
        if (++seen > ZIP_MAX_ENTRIES) {
          return reject(new Error(`The zip holds more than ${ZIP_MAX_ENTRIES} entries`));
        }

        // Skip directory entries — tar-stream creates them implicitly —
        // links, and names that lead out of the server's folder.
        const checked =
          /[\\/]$/.test(entry.fileName) || isZipLink(entry) ? null : entryName(entry.fileName);
        const renamed = checked === null ? null : rename(checked);
        const name = renamed === null ? null : entryName(renamed);
        if (name === null) {
          zipfile.readEntry();
          return;
        }

        unpacked += entry.uncompressedSize;
        if (unpacked > maxBytes) {
          return reject(new Error(`The zip unpacks to more than ${maxBytes} bytes`));
        }

        entryPaths.push(name);
        progress?.onFile?.();

        zipfile.openReadStream(entry, (err, readStream) => {
          if (failed) return;
          if (err || !readStream) return reject(err ?? new Error("Failed to read ZIP entry"));

          const tarEntry = pack.entry(
            { name, size: entry.uncompressedSize, mtime: entry.getLastModDate() },
            (err) => {
              if (err) return reject(err);
              if (!failed) zipfile.readEntry();
            },
          );

          reading = readStream;
          readStream.on("error", reject);
          countBytes(readStream, progress);
          readStream.pipe(tarEntry);
        });
      };

      zipfile.on("end", () => pack.finalize());
      zipfile.on("error", reject);
    });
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
    await rm(converted, { force: true });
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
