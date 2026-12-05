import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open as fsOpen, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { createGzip, createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import yauzl from "yauzl";
import { runBackupJob } from "./backup-jobs";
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
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { appendChunk, assertUploadOwner, sweepOld, tooLarge } from "./staging";
import { ANALYSE_MAX_NAMES, uploadMaxBytes } from "../limits";
import { HostError } from "../errors";
import {
  assertPlainName,
  assertServerRef,
  isInsideDir,
  resolveInside,
  sanitizeBackupFilename,
} from "../paths";
import type {
  BackupComponent,
  BackupContents,
  HostBackups,
  ImportedArchive,
  ServerRef,
} from "../types";

/**
 * Backups on this machine: archives in the backup directory, made from and
 * unpacked into the folders of the servers in the data directory.
 *
 * An archive is named by where it is inside the backup directory
 * ("<server id>/<file>", "imports/<file>"), a server by its reference. Where
 * that is on disk is worked out here, and nothing outside the two
 * directories is read, written or deleted.
 *
 * A link in a server's folder is never followed (see contained-file): it is
 * left out of a backup, and a restore removes it rather than write through
 * it. An archive's own links are not restored.
 *
 * scripts/backup-worker.js does the same work in a process of its own (see
 * backup-jobs). It is plain CommonJS and carries its own copy of the archive
 * code; keep the two in step.
 */

// ---------------------------------------------------------------------------
// Component → what it covers (relative to the server's folder)
// ---------------------------------------------------------------------------

const COMPONENT_DIRS: Record<BackupComponent, string[]> = {
  world: ["world", "world_nether", "world_the_end"],
  config: ["server.properties", "bukkit.yml", "spigot.yml", "paper.yml", "config"],
  mods: ["mods"],
  plugins: ["plugins"],
  datapacks: ["world/datapacks"],
};

const IMPORT_FOLDER = "imports";
const UPLOAD_ID = /^[a-f0-9-]{36}$/i;
/** What the import folder holds before it is imported: chunked uploads and downloads. */
const STAGED =
  /^(upload-([a-z0-9]{1,64}-)?[a-f0-9-]{36}\.tmp|download-\d+-[a-z0-9]+|\d+-.+\.tar\.gz\.part)$/i;

const OUTSIDE_BACKUPS = "Access denied: path is outside the backup directory";
const OUTSIDE_IMPORTS = "Import source is outside the import directory";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assertComponents(components: unknown): asserts components is BackupComponent[] {
  if (
    !Array.isArray(components) ||
    components.some((component) => !Object.hasOwn(COMPONENT_DIRS, component))
  ) {
    throw new HostError("INVALID_NAME", "Not a list of backup components");
  }
}

/** itzg/minecraft-server runs as UID/GID 1000 — fix ownership after restore */
async function fixOwnership(dirPath: string): Promise<void> {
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

/**
 * Adds one plain file of the server's folder. What is not one (a link, or a
 * file that is gone by now) is left out. A file that cannot be read to the
 * end ends the backup: an archive with half a file in it is no backup.
 */
async function addFileToTar(
  pack: tar.Pack,
  serverDir: string,
  segments: readonly string[],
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
    await new Promise<void>((resolve, reject) => {
      // Names in an archive have forward slashes, on every system.
      const entryStream = pack.entry({ name: segments.join("/"), size, mtime }, (err) =>
        err ? reject(err) : resolve(),
      );
      // Read through the file that was checked, not through its name again.
      const source = handle.createReadStream();
      // The backup ends with the message below (see create), not this one.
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

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What a backup leaves out without a word: a name that is gone, a link, anything but a plain file. */
function isLeftOut(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return err instanceof NotAPlainFileError || code === "ENOENT" || code === "ENOTDIR";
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
): Promise<number> {
  const seen = await lookInside(serverDir, segments).catch((err) => {
    if (isLeftOut(err)) return null;
    throw new Error(`Could not read ${segments.join("/")}: ${messageOf(err)}`);
  });
  if (seen?.kind === "file") return addFileToTar(pack, serverDir, segments);
  if (seen?.kind !== "folder") return 0;

  let totalSize = 0;
  // A folder below that cannot be read ends the backup too.
  for await (const entry of walkInside(serverDir, segments, { strict: true })) {
    if (entry.kind === "file") totalSize += await addFileToTar(pack, serverDir, entry.segments);
  }
  return totalSize;
}

/** Reads through a .tar.gz and hands every entry to `onEntry`, which decides what becomes of it. */
function walkArchive(
  archivePath: string,
  onEntry: (
    header: tar.Headers,
    stream: NodeJS.ReadableStream,
    next: () => void,
    fail: (err: unknown) => void,
  ) => void,
): Promise<void> {
  return new Promise<void>((resolve, settleWithError) => {
    const extract = tar.extract();
    const source = createReadStream(archivePath);
    const gunzip = createGunzip();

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

/** A link in the server's folder makes way for what the archive holds there. */
const MAKE_WAY = { replaceLinks: true };

/**
 * Where an archive entry's name leads, inside the server's folder, with
 * forward slashes: "./world/a" and "world/./a" are "world/a", and
 * "world/../plugins/x" is "plugins/x". Null for a name that leads out of the
 * folder or to the folder itself. Everything about an entry (which component
 * it belongs to, where it is written) goes by this name, never the raw one.
 */
export function entryName(raw: string): string | null {
  const name = path.posix.normalize(raw.replace(/\\/g, "/")).replace(/\/+$/, "");
  if (name === "." || name === ".." || name.startsWith("../") || path.posix.isAbsolute(name)) {
    return null;
  }
  return name;
}

/**
 * Unpacks the entries `wanted` accepts into `serverDir`. One that would land
 * outside is left out, and so is everything that is neither a file nor a
 * folder: a link in an archive is never made. Nothing is written through a
 * link that is in the server's folder.
 */
function extractInto(
  archivePath: string,
  serverDir: string,
  wanted: (name: string) => boolean,
): Promise<void> {
  return walkArchive(archivePath, (header, stream, next, fail) => {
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
  });
}

function componentOf(entryPath: string): BackupComponent | null {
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

/**
 * Stream-convert a ZIP file on disk to a tar.gz file on disk.
 * Uses yauzl (random-access, one entry at a time) so memory stays low
 * even for multi-GB archives.
 */
function convertZipToTarGz(zipPath: string, tarGzPath: string): Promise<string[]> {
  return new Promise((resolve, settleWithError) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) return settleWithError(err ?? new Error("Failed to open ZIP"));

      const entryPaths: string[] = [];
      const pack = tar.pack();
      const gzip = createGzip();
      const output = createWriteStream(tarGzPath);

      // Whatever fails first ends the conversion, and every stream with it, so
      // the promise settles and no file stays open.
      let failed = false;
      const reject = (cause: unknown) => {
        if (failed) return;
        failed = true;
        zipfile.close();
        pack.destroy();
        gzip.destroy();
        output.destroy();
        settleWithError(cause);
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
        // Skip directory entries — tar-stream creates them implicitly — and
        // names that lead out of the server's folder.
        const name = /[\\/]$/.test(entry.fileName) ? null : entryName(entry.fileName);
        if (name === null) {
          zipfile.readEntry();
          return;
        }

        entryPaths.push(name);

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

          readStream.on("error", reject);
          readStream.pipe(tarEntry);
        });
      });

      zipfile.on("end", () => pack.finalize());
      zipfile.on("error", reject);
    });
  });
}

// ---------------------------------------------------------------------------
// The host's backups
// ---------------------------------------------------------------------------

export function createLocalBackups(deps: LocalHostDeps): HostBackups {
  const backupDir = () => path.resolve(deps.storage.getBackupDir());
  const importDir = () => path.join(backupDir(), IMPORT_FOLDER);

  /** Where an archive is on disk. Refuses what is not a file inside the backup directory. */
  function locate(location: string): string {
    const root = backupDir();
    const resolved = resolveInside(root, location, OUTSIDE_BACKUPS);
    if (resolved === root) throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_BACKUPS);
    return resolved;
  }

  /** A location has forward slashes, whatever the system's separator is. */
  function locationOf(file: string): string {
    return path.relative(backupDir(), file).split(path.sep).join("/");
  }

  function serverDir(server: ServerRef): Promise<string> {
    assertServerRef(server);
    return deps.storage.resolveServerDataPath(
      server.projectKey,
      server.identifier,
      olderFolderCheck(deps, server),
    );
  }

  /**
   * The file an upload arrives in. Its owner is part of the name: another
   * user who sends a piece under the same id adds to an upload of their own.
   */
  function uploadFile(uploadId: string, owner: string): string {
    if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) {
      throw new HostError("INVALID_NAME", "Not an upload id");
    }
    return path.join(importDir(), `upload-${assertUploadOwner(owner)}-${uploadId}.tmp`);
  }

  return {
    async create(server, { filename, components }) {
      assertPlainName(filename, "Backup file name");
      assertComponents(components);
      const from = await serverDir(server);

      const destDir = path.join(backupDir(), server.id);
      await mkdir(destDir, { recursive: true });
      const filePath = path.join(destDir, filename);

      const pack = tar.pack();
      const addAll = async () => {
        for (const component of components) {
          for (const rel of COMPONENT_DIRS[component]) {
            await addToTar(pack, from, rel.split("/"));
          }
        }
        pack.finalize();
      };

      // Packed and written at the same time: the archive is not held in memory.
      const written = pipeline(pack, createGzip(), createWriteStream(filePath));
      try {
        await Promise.all([addAll(), written]);
      } catch (err) {
        // Half an archive is none: it goes, and so does what still writes it.
        // (Without the error: the pack's open entry would throw it again.)
        pack.destroy();
        await written.catch(() => {});
        await rm(filePath, { force: true });
        throw err;
      }

      const archiveStat = await stat(filePath);
      return { location: locationOf(filePath), size: archiveStat.size };
    },

    async restore(server, location, components) {
      const archivePath = locate(location);
      const into = await serverDir(server);

      let wanted: (name: string) => boolean = () => true;
      if (components) {
        assertComponents(components);
        // Folders, and exact matches for single files like server.properties.
        const allowed = components.flatMap((component) => COMPONENT_DIRS[component]);
        wanted = (name) => allowed.some((d) => name === d || name.startsWith(d + "/"));
      }

      await extractInto(archivePath, into, wanted);
      await fixOwnership(into);
    },

    async remove(location) {
      await rm(locate(location), { force: true });
    },

    async analyse(location): Promise<BackupContents> {
      const archivePath = locate(location);

      const components: Record<BackupComponent, string[]> = {
        world: [],
        config: [],
        mods: [],
        plugins: [],
        datapacks: [],
      };
      let totalFiles = 0;
      let totalSize = 0;
      let listed = 0;
      let truncated = false;

      await walkArchive(archivePath, (header, stream, next) => {
        if (header.type === "file") {
          totalFiles++;
          totalSize += header.size ?? 0;

          const name = entryName(header.name);
          const component = name === null ? null : componentOf(name);
          if (name !== null && component) {
            if (listed < ANALYSE_MAX_NAMES) {
              components[component].push(name);
              listed++;
            } else {
              truncated = true;
            }
          }
        }

        stream.resume();
        next();
      });

      return { components, truncated, totalFiles, totalSize };
    },

    async size(location) {
      const archivePath = locate(location);
      try {
        return (await stat(archivePath)).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },

    async read(location, offset, length) {
      const fh = await fsOpen(locate(location), "r");
      try {
        const { size } = await fh.stat();
        const wanted = Math.max(0, Math.min(length, size - offset));
        const buf = Buffer.alloc(wanted);
        const { bytesRead } = await fh.read(buf, 0, wanted, offset);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      } finally {
        await fh.close();
      }
    },

    async importArchive(staged, requestedFilename): Promise<ImportedArchive> {
      const imports = importDir();
      const tempFilePath = resolveInside(backupDir(), staged, OUTSIDE_IMPORTS);
      if (!isInsideDir(imports, tempFilePath) || tempFilePath === imports) {
        throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_IMPORTS);
      }
      // The name becomes part of the stored path below.
      const filename = sanitizeBackupFilename(requestedFilename);
      await mkdir(imports, { recursive: true });

      const isZip = await isZipFile(tempFilePath);
      const storedFilename = isZip ? filename.replace(/\.zip$/i, ".tar.gz") : filename;
      const finalPath = path.join(imports, `${Date.now()}-${storedFilename}`);
      // A .zip is converted into this file first; it gets its name once whole.
      const converted = `${finalPath}.part`;
      let entryPaths: string[] = [];

      // The archive is read whole before it gets its name. One that cannot
      // be read is not kept, and neither is the upload it came from.
      try {
        if (isZip) {
          entryPaths = await convertZipToTarGz(tempFilePath, converted);
        } else {
          await walkArchive(tempFilePath, (header, stream, next) => {
            const name = entryName(header.name);
            if (header.type === "file" && name !== null) entryPaths.push(name);
            stream.resume();
            next();
          });
        }
      } catch (err) {
        await rm(converted, { force: true });
        await rm(tempFilePath, { force: true });
        throw new Error(
          "The uploaded file is not a backup archive that can be read " +
            `(${err instanceof Error ? err.message : String(err)})`,
        );
      }

      if (isZip) {
        await rename(converted, finalPath);
        await rm(tempFilePath, { force: true });
      } else {
        await rename(tempFilePath, finalPath);
      }

      const fileStat = await stat(finalPath);
      return {
        location: locationOf(finalPath),
        size: fileStat.size,
        storedFilename,
        components: detectComponentsFromPaths(entryPaths),
      };
    },

    async stageChunk(uploadId, index, data, owner) {
      const file = uploadFile(uploadId, owner);
      await mkdir(importDir(), { recursive: true });
      await appendChunk(file, index, data);
      return { staged: locationOf(file) };
    },

    async sweepStaged(maxAgeMs) {
      // Uploads that never finished, and downloads that were never imported.
      return sweepOld(importDir(), (name) => STAGED.test(name), maxAgeMs);
    },

    async stagedUpload(uploadId, owner) {
      const file = uploadFile(uploadId, owner);
      try {
        const s = await stat(file);
        return { staged: locationOf(file), size: s.size };
      } catch {
        return null;
      }
    },

    async stageStream(stream) {
      await mkdir(importDir(), { recursive: true });
      const file = path.join(
        importDir(),
        `download-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      );
      const nodeStream = Readable.fromWeb(stream as unknown as Parameters<typeof Readable.fromWeb>[0]);
      // As much as an upload may hold, and not a byte more.
      const max = uploadMaxBytes();
      let received = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.length;
          if (received > max) done(tooLarge(max));
          else done(null, chunk);
        },
      });
      try {
        await pipeline(nodeStream, limit, createWriteStream(file));
      } catch (err) {
        await rm(file, { force: true });
        throw err;
      }
      return { staged: locationOf(file) };
    },

    async runJob(job, sink) {
      const dirs = { data: path.resolve(deps.storage.getDataDir()), backup: backupDir() };
      // The worker is told which folder is the server's: it cannot tell
      // whether a folder of the older naming is (see LocalHostDeps.olderFolder).
      const folder =
        job.type === "backup:import" ? undefined : path.basename(await serverDir(job.server));
      return runBackupJob(dirs, job, sink, folder);
    },
  };
}
