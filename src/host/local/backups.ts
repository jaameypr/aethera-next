import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, open as fsOpen, readdir, rm, stat, unlink } from "node:fs/promises";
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
import { claimRoomFor, claimsFolder, type RoomClaim } from "./room-claims";
import { nodeStreamToWeb } from "./files";
import { assertUploadOwner, sweepOld, tooLarge } from "./staging";
import { ANALYSE_MAX_NAMES, uploadMaxBytes } from "../limits";
import { HostError } from "../errors";
import {
  assertPlainName,
  assertServerRef,
  IMPORT_FOLDER,
  isInsideDir,
  resolveInside,
  RESTORE_COPY_FOLDER,
} from "../paths";
import type { BackupComponent, BackupContents, HostBackups, ImportedArchive, ServerRef } from "../types";

/**
 * What a download that said no size promises on the disk at a time, as it
 * arrives: a sixteenth of what an upload may hold, at most 256 MiB.
 */
export function downloadClaimStep(): number {
  return Math.max(1, Math.min(256 * 1024 * 1024, Math.ceil(uploadMaxBytes() / 16)));
}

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

/**
 * What the import folder holds before it is imported: uploads in pieces (the
 * panel's store keeps them there, PanelStore.importUploads), downloads, and
 * archives being converted.
 */
const STAGED =
  /^(upload-([a-z0-9]{1,64}-)?[a-f0-9-]{36}\.tmp|download-\d+-[a-z0-9]+|download-[a-z0-9]{1,64}-[a-f0-9-]{36}|\d+-.+\.tar\.gz\.part)$/i;
/** A download of a user's: "download-<owner>-<id>". */
const DOWNLOAD_FILE = /^download-([a-z0-9]{1,64})-([a-f0-9-]{36})$/;
const DOWNLOAD_ID = /^[a-f0-9-]{36}$/;

/** What the folder of restore copies holds (paths.ts, restoreCopyLocation). */
const RESTORE_COPY_NAME = /^[0-9a-f-]{36}\.tar\.gz$/;
/** An archive on its way in (receive): put in place when whole, else left only by a stop. */
const RECEIVING = /^\.aethera-[0-9a-f]{16}\.part$/;
/** The folders archives are received into: a server's, and the restore copies'. */
const RECEIVE_FOLDER = /^([0-9a-f]{24}|restores)$/;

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
      const part = path.join(dir, `.aethera-${randomBytes(8).toString("hex")}.part`);
      // Said before anything of it is read: one that would not fit is not
      // begun. What it has still to bring is promised on its disk while it
      // arrives, as a download's is.
      let unclaim = async () => {};
      if (options?.size !== undefined) {
        try {
          unclaim = await claimRoomFor({
            claims: claimsFolder(deps.storage.getDataDir()),
            dir,
            bytes: options.size,
            what: "in the backup folder for this archive",
            file: part,
          });
        } catch (err) {
          await stream.cancel().catch(() => {});
          throw err;
        }
      }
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
        await unclaim();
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

    async stageStream(stream, by) {
      // The owner is part of the name: what a user has staged is counted
      // from the folder, also after the panel was restarted.
      let owner: string;
      try {
        owner = assertUploadOwner(by?.owner);
      } catch (err) {
        await stream.cancel().catch(() => {});
        throw err;
      }
      if (typeof by.id !== "string" || !DOWNLOAD_ID.test(by.id)) {
        await stream.cancel().catch(() => {});
        throw new HostError("INVALID_NAME", "Not a download id");
      }
      const size = by.size;
      if (!Number.isSafeInteger(size) || size < 0) {
        await stream.cancel().catch(() => {});
        throw new HostError("INVALID_NAME", "Not a size");
      }
      const grows = by.grows === true;
      const file = path.join(importDir(), `download-${owner}-${by.id}`);
      let received = 0;
      // What the download has still to bring is promised on its disk while it
      // runs (a claim, less what of its file is written): other uploads,
      // downloads and jobs count it as taken, the backup worker's too; and
      // among what its user has promised, as their uploads' rests (refused
      // past what one upload may hold). One that said no size promises a
      // step at a time as it arrives, up to `size`.
      const step = downloadClaimStep();
      let claimed = grows ? Math.min(size, step) : size;
      let claim: RoomClaim;
      try {
        await mkdir(importDir(), { recursive: true });
        // The folder is on the disk servers and backups are written to.
        claim = await claimRoomFor({
          claims: claimsFolder(deps.storage.getDataDir()),
          dir: importDir(),
          bytes: claimed,
          what: "for this download",
          owner,
          file,
        });
      } catch (err) {
        await stream.cancel().catch(() => {});
        throw err;
      }
      const nodeStream = Readable.fromWeb(stream as unknown as Parameters<typeof Readable.fromWeb>[0]);
      // As much as an upload may hold, and not a byte more.
      const max = uploadMaxBytes();
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.length;
          if (received > max) return done(tooLarge(max));
          if (received <= claimed) return done(null, chunk);
          // Not a byte is written that is not promised: past `size`, none is.
          const more = Math.min(size, received + step);
          if (!grows) return done(new HostError("TOO_LARGE", "The download is larger than it said it would be"));
          if (more < received) return done(tooLarge(size));
          claim.resize(more).then(() => {
            claimed = more;
            done(null, chunk);
          }, done);
        },
      });
      let created = false;
      try {
        // Never onto a file that is there: an id is used once.
        const out = createWriteStream(file, { flags: "wx" });
        out.once("open", () => (created = true));
        await pipeline(nodeStream, limit, out);
      } catch (err) {
        if (created) await rm(file, { force: true });
        await stream.cancel().catch(() => {});
        throw err;
      } finally {
        await claim();
      }
      return { staged: locationOf(file) };
    },

    async stagedDownloads(owner) {
      const who = assertUploadOwner(owner);
      const names = await readdir(importDir()).catch(() => [] as string[]);
      const downloads: Array<{ id: string; size: number }> = [];
      for (const name of names) {
        const match = DOWNLOAD_FILE.exec(name);
        if (!match || match[1] !== who) continue;
        const seen = await stat(path.join(importDir(), name)).catch(() => null);
        if (seen?.isFile()) downloads.push({ id: match[2], size: seen.size });
      }
      return downloads;
    },

    async removeStaged(staged) {
      const file = resolveInside(backupDir(), staged, OUTSIDE_IMPORTS);
      if (path.dirname(file) !== importDir() || !STAGED.test(path.basename(file))) {
        throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_IMPORTS);
      }
      await rm(file, { force: true });
    },

    async runJob(job, sink) {
      const dirs = { data: path.resolve(deps.storage.getDataDir()), backup: backupDir() };
      // A world's conversion asks for room for the world itself, once it has
      // read the zip's directory (see backup-worker). The worker is told which folder is the server's: it cannot tell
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
