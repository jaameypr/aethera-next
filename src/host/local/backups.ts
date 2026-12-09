import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, open as fsOpen, readdir, rm, stat, statfs, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { runBackupJob } from "./backup-jobs";
import {
  assertComponents,
  componentOf,
  entryName,
  importStagedArchive,
  packArchive,
  unpackArchive,
  walkArchive,
} from "./backup-archives";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { nodeStreamToWeb } from "./files";
import { appendAt, assertUploadOwner, sweepOld, tooLarge } from "./staging";
import { ANALYSE_MAX_NAMES, uploadMaxBytes } from "../limits";
import { HostError } from "../errors";
import {
  assertPlainName,
  assertServerRef,
  isInsideDir,
  PIECE_UPLOAD_FILE,
  PIECE_UPLOAD_FOLDER,
  resolveInside,
  RESTORE_COPY_FOLDER,
} from "../paths";
import type { BackupComponent, BackupContents, HostBackups, ImportedArchive, ServerRef } from "../types";

export { entryName } from "./backup-archives";

/**
 * Backups on this machine: archives in the backup directory, made from and
 * unpacked into the folders of the servers in the data directory.
 *
 * An archive is named by where it is inside the backup directory
 * ("<server id>/<file>", "imports/<file>"), a server by its reference. Where
 * that is on disk is worked out here, and nothing outside the two
 * directories is read, written or deleted.
 *
 * The packing and unpacking itself is backup-archives, the same code the
 * backup worker (a process of its own, see backup-jobs) is built from.
 */

const IMPORT_FOLDER = "imports";
const UPLOAD_ID = /^[a-f0-9-]{36}$/;
/** What the import folder holds before it is imported: chunked uploads and downloads. */
const STAGED =
  /^(upload-([a-z0-9]{1,64}-)?[a-f0-9-]{36}\.tmp|download-\d+-[a-z0-9]+|\d+-.+\.tar\.gz\.part)$/i;

/** What the folder of restore copies holds (paths.ts, restoreCopyLocation). */
const RESTORE_COPY_NAME = /^[0-9a-f-]{36}\.tar\.gz$/;
/** An archive on its way in (receive): put in place when whole, else left only by a stop. */
const RECEIVING = /^\.aethera-[0-9a-f]{16}\.part$/;
/** The folders archives are received into: a server's, and the restore copies'. */
const RECEIVE_FOLDER = /^([0-9a-f]{24}|restores)$/;

/**
 * Room an archive must leave free besides itself, so the disk the games
 * write to is not filled up by a copy: 256 MiB, and 5 % of a large one.
 */
export function receiveMargin(size: number): number {
  return Math.max(256 * 1024 * 1024, Math.ceil(size * 0.05));
}

const MIB = 1024 * 1024;

/** Bytes free on the disk a directory is on. */
async function diskFree(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return Number(fs.bavail) * Number(fs.bsize);
}

/**
 * Refuses `size` bytes that would not fit into `dir` with their margin (an
 * archive by default). `what` says in the refusal where they would go.
 */
export async function assertRoomFor(
  dir: string,
  size: number,
  what = "in the backup folder for this archive",
  freeBytes: (dir: string) => Promise<number> = diskFree,
): Promise<void> {
  const free = await freeBytes(dir);
  const needed = size + receiveMargin(size);
  if (needed > free) {
    throw new HostError(
      "REFUSED",
      `Not enough free space ${what}: ${Math.ceil(needed / MIB)} MiB needed ` +
        `(with room to spare), ${Math.floor(free / MIB)} MiB free`,
    );
  }
}

const FOR_A_WORLD = "in the backup folder for the converted world";

const OUTSIDE_BACKUPS = "Access denied: path is outside the backup directory";
const OUTSIDE_IMPORTS = "Import source is outside the import directory";

/**
 * Where the archive at `location` is on disk, in the backup directory
 * `backupDir`. Refuses what is not a file inside it.
 */
export function locateArchive(backupDir: string, location: string): string {
  const root = path.resolve(backupDir);
  const resolved = resolveInside(root, location, OUTSIDE_BACKUPS);
  if (resolved === root) throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_BACKUPS);
  return resolved;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The host's backups
// ---------------------------------------------------------------------------

export function createLocalBackups(deps: LocalHostDeps): HostBackups {
  const backupDir = () => path.resolve(deps.storage.getBackupDir());
  const importDir = () => path.join(backupDir(), IMPORT_FOLDER);

  /** Where an archive is on disk. Refuses what is not a file inside the backup directory. */
  function locate(location: string): string {
    return locateArchive(backupDir(), location);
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

  /**
   * Refuses (REFUSED) to convert a world zip whose archive the backup disk
   * cannot take with room to spare. The archive is about as large as the zip.
   * An upload the worker would not take is left to it to refuse.
   */
  async function assertRoomForWorld(dataDir: string, staged: unknown): Promise<void> {
    if (typeof staged !== "string" || !PIECE_UPLOAD_FILE.test(staged)) return;
    const zip = await stat(path.join(dataDir, PIECE_UPLOAD_FOLDER, staged)).catch(() => null);
    if (!zip) return;
    await mkdir(backupDir(), { recursive: true });
    await assertRoomFor(backupDir(), zip.size, FOR_A_WORLD);
  }

  return {
    async create(server, { filename, components }) {
      assertPlainName(filename, "Backup file name");
      assertComponents(components);
      const from = await serverDir(server);

      const destDir = path.join(backupDir(), server.id);
      await mkdir(destDir, { recursive: true });
      const filePath = path.join(destDir, filename);

      const { size } = await packArchive(from, filePath, components);
      return { location: locationOf(filePath), size };
    },

    async restore(server, location, components) {
      const archivePath = locate(location);
      const into = await serverDir(server);

      await unpackArchive(archivePath, into, components);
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

    async open(location) {
      // An archive is a plain file: a link in its place is not followed.
      const fh = await fsOpen(locate(location), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") throw new HostError("NOT_FOUND", "The backup archive is not there");
          throw err;
        },
      );
      try {
        const seen = await fh.stat();
        if (!seen.isFile()) throw new HostError("NOT_FOUND", "The backup archive is not there");
        const size = seen.size;
        // Exactly as long as it was when it was opened.
        const nodeStream = createReadStream("", { fd: fh, start: 0, end: Math.max(size - 1, 0), autoClose: true });
        if (size === 0) {
          nodeStream.destroy();
          return { stream: new ReadableStream<Uint8Array>({ start: (c) => c.close() }), size };
        }
        return { stream: nodeStreamToWeb(nodeStream), size };
      } catch (err) {
        await fh.close().catch(() => {});
        throw err;
      }
    },

    async receive(location, stream, options) {
      const target = locate(location);
      const dir = path.dirname(target);
      await mkdir(dir, { recursive: true });
      // Said before anything of it is read: one that would not fit is not begun.
      if (options?.size !== undefined) {
        try {
          await assertRoomFor(dir, options.size);
        } catch (err) {
          await stream.cancel().catch(() => {});
          throw err;
        }
      }
      const part = path.join(dir, `.aethera-${randomBytes(8).toString("hex")}.part`);
      let received = 0;
      const count = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.length;
          if (options?.size !== undefined && received > options.size) {
            done(new Error("The archive is not the size it was said to be"));
          } else done(null, chunk);
        },
      });
      try {
        await pipeline(
          Readable.fromWeb(stream as unknown as Parameters<typeof Readable.fromWeb>[0]),
          count,
          createWriteStream(part, { flags: "wx" }),
        );
        if (options?.size !== undefined && received !== options.size) {
          throw new Error("The archive is not the size it was said to be");
        }
        // Put in place only if nothing is there: an archive is never replaced.
        await link(part, target).catch((err: NodeJS.ErrnoException) => {
          if (err.code === "EEXIST") throw new HostError("REFUSED", "There is a backup archive of that name already");
          throw err;
        });
      } catch (err) {
        await stream.cancel().catch(() => {});
        throw err;
      } finally {
        await unlink(part).catch(() => {});
      }
      return { location: locationOf(target), size: received };
    },

    async importArchive(staged, requestedFilename): Promise<ImportedArchive> {
      const imports = importDir();
      const tempFilePath = resolveInside(backupDir(), staged, OUTSIDE_IMPORTS);
      if (!isInsideDir(imports, tempFilePath) || tempFilePath === imports) {
        throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_IMPORTS);
      }
      const stored = await importStagedArchive(imports, tempFilePath, requestedFilename);
      return {
        location: locationOf(stored.file),
        size: stored.size,
        storedFilename: stored.storedFilename,
        components: stored.components,
      };
    },

    async stageChunk(uploadId, offset, data, owner) {
      const file = uploadFile(uploadId, owner);
      await mkdir(importDir(), { recursive: true });
      const size = await appendAt(file, offset, data, uploadMaxBytes());
      return { staged: locationOf(file), size };
    },

    async sweepStaged(maxAgeMs) {
      // Uploads that never finished, and downloads that were never imported;
      // copies left by a restore that did not end (the panel or runner stopped).
      // And what a receive was writing when it was stopped: a receive under
      // way writes all the time, so one not written to for that long is left.
      let receiving = 0;
      const folders = await readdir(backupDir()).catch(() => [] as string[]);
      for (const folder of folders) {
        if (!RECEIVE_FOLDER.test(folder)) continue;
        receiving += await sweepOld(path.join(backupDir(), folder), (name) => RECEIVING.test(name), maxAgeMs);
      }
      return (
        (await sweepOld(importDir(), (name) => STAGED.test(name), maxAgeMs)) +
        (await sweepOld(path.join(backupDir(), RESTORE_COPY_FOLDER), (name) => RESTORE_COPY_NAME.test(name), maxAgeMs)) +
        receiving
      );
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
      if (job.type === "world:convert") await assertRoomForWorld(dirs.data, job.staged);
      // The worker is told which folder is the server's: it cannot tell
      // whether a folder of the older naming is (see LocalHostDeps.olderFolder).
      // An import and a world's conversion name no server.
      const folder =
        job.type === "backup:import" || job.type === "world:convert"
          ? undefined
          : path.basename(await serverDir(job.server));
      return runBackupJob(dirs, job, sink, folder);
    },
  };
}
