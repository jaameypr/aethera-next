import path from "node:path";
import { lstat, open, readdir, rename, rm, stat } from "node:fs/promises";
import yauzl from "yauzl";
import { HostError } from "../errors";
import { assertPlainName, IMPORT_FOLDER, PACK_UPLOAD_FOLDER } from "../paths";
import type { PanelStore } from "../types";
import type { LocalHostDeps } from "./deps";
import { nodeStreamToWeb } from "./files";
import { assertUploadOwner, sweepOld } from "./staging";
import { claimRoom } from "./disk-room";
import { claimsFolder, roomClaims } from "./room-claims";
import { openTemplateZip } from "./template-zip";
import { createPieceUploads, PIECE_UPLOAD_FOLDER } from "./upload-staging";

/**
 * The panel's own store on this machine: user uploads in the upload
 * directory, modpack files on their way into a server in a folder of the data
 * directory, backup archives on their way into an import in the import
 * folder of the backup directory.
 *
 * Nothing here takes a path. An upload is named by one plain file name, a
 * modpack file by the id of its upload; both are checked before a path is
 * made of them.
 */

const UPLOAD_ID = /^[a-f0-9-]{36}$/;
/** The name the panel gives a user's file. Files of before 1.3.0 have others. */
const USER_FILE = /^upload-[a-f0-9-]{36}$/;
const PACK_FILE = /^(upload-([a-z0-9]{1,64}-)?[a-f0-9-]{36}\.tmp|pack-([a-z0-9]{1,64}-)?[a-f0-9-]{36}\.mrpack)$/i;
/** A kept file of a user's: "pack-<owner>-<id>.mrpack". */
const KEPT_FILE = /^pack-[a-z0-9]{1,64}-[a-f0-9-]{36}\.mrpack$/;

export interface PanelStoreDeps {
  storage: Pick<LocalHostDeps["storage"], "getUploadDir" | "getDataDir" | "getBackupDir">;
}

function isMissing(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "ENOENT";
}

async function isThere(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

const MRPACK_INDEX = "modrinth.index.json";
/** An index of a modpack lists files and their hashes: a megabyte is plenty. */
const MRPACK_INDEX_MAX_BYTES = 1024 * 1024;

/**
 * The text of one entry of a zip on disk, read without reading the rest. At
 * most `maxBytes` (TOO_LARGE beyond). Fails with a plain message for a file
 * that is no zip, or has no such entry.
 */
function readZipEntryText(file: string, entryName: string, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err || !zip) return reject(new Error("The uploaded file is not an .mrpack file"));
      let done = false;
      const finish = (fail: Error | null, text?: string) => {
        if (done) return;
        done = true;
        zip.close();
        if (fail) reject(fail);
        else resolve(text!);
      };
      zip.on("error", () => finish(new Error("The uploaded file is not an .mrpack file")));
      zip.on("end", () => finish(new Error(`${entryName} is not in the .mrpack file`)));
      zip.on("entry", (entry: yauzl.Entry) => {
        if (entry.fileName !== entryName) return zip.readEntry();
        if (entry.uncompressedSize > maxBytes) {
          return finish(new HostError("TOO_LARGE", `${entryName} is larger than it may be`));
        }
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) return finish(new Error(`${entryName} cannot be read`));
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              stream.destroy();
              finish(new HostError("TOO_LARGE", `${entryName} is larger than it may be`));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("end", () => finish(null, Buffer.concat(chunks).toString("utf-8")));
          stream.on("error", () => finish(new Error(`${entryName} cannot be read`)));
        });
      });
      zip.readEntry();
    });
  });
}

export function createPanelStore(deps: PanelStoreDeps): PanelStore {
  function uploadDir(): string {
    return path.resolve(deps.storage.getUploadDir());
  }

  function uploadFile(name: string): string {
    return path.join(uploadDir(), assertPlainName(name));
  }

  function packDir(): string {
    return path.join(path.resolve(deps.storage.getDataDir()), PACK_UPLOAD_FOLDER);
  }

  function packId(uploadId: string): string {
    if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) {
      throw new HostError("INVALID_NAME", "Not an upload id");
    }
    return uploadId;
  }

  /** A file that is still arriving (packUploads writes it). */
  // The user an upload belongs to is part of each name: another user who
  // sends a piece under the same id adds to a file of their own.
  function stagedFile(uploadId: string, owner: string): string {
    return path.join(packDir(), `upload-${assertUploadOwner(owner)}-${packId(uploadId)}.tmp`);
  }

  /** A file that has arrived and waits for its server. */
  function keptFile(uploadId: string, owner: string): string {
    return path.join(packDir(), `pack-${assertUploadOwner(owner)}-${packId(uploadId)}.mrpack`);
  }

  // The uploads count what a restore, a converted world or a download
  // promised on their disk (room-claims), in this process or the worker's.
  claimRoom(roomClaims(() => claimsFolder(deps.storage.getDataDir())));

  const pieceFolder = () => path.join(path.resolve(deps.storage.getDataDir()), PIECE_UPLOAD_FOLDER);
  const pieceUploads = createPieceUploads(pieceFolder);
  const userPieces = () => path.join(uploadDir(), PIECE_UPLOAD_FOLDER);
  const userUploads = createPieceUploads(userPieces);

  return {
    uploads: {
      async take(owner, uploadId, name) {
        const file = uploadFile(name);
        try {
          await rename(path.join(userPieces(), userUploads.fileName(owner, uploadId)), file);
          return true;
        } catch (err) {
          if (isMissing(err)) return false;
          throw err;
        }
      },

      async has(name) {
        try {
          return (await stat(uploadFile(name))).isFile();
        } catch (err) {
          if (isMissing(err)) return false;
          throw err;
        }
      },

      async open(name) {
        const file = uploadFile(name);
        // Opened here, so that a file that is gone fails the call and not the
        // stream somebody is already reading.
        let handle;
        try {
          handle = await open(file, "r");
        } catch (err) {
          if (isMissing(err)) throw new HostError("NOT_FOUND", "File not found");
          throw err;
        }
        return nodeStreamToWeb(handle.createReadStream());
      },

      async remove(name) {
        await rm(uploadFile(name), { force: true });
      },

      async olderThan(maxAgeMs) {
        let names: string[];
        try {
          names = await readdir(uploadDir());
        } catch (err) {
          if (isMissing(err)) return [];
          throw err;
        }
        const before = Date.now() - maxAgeMs;
        const old: string[] = [];
        for (const name of names) {
          if (!USER_FILE.test(name)) continue;
          const seen = await lstat(path.join(uploadDir(), name)).catch(() => null);
          if (seen?.isFile() && seen.mtimeMs < before) old.push(name);
        }
        return old;
      },
    },

    userUploads,

    pieceUploads,

    templateZip: (owner, uploadId) => openTemplateZip(path.join(pieceFolder(), pieceUploads.fileName(owner, uploadId))),

    // Next to the archives they become: the import renames one into place.
    importUploads: createPieceUploads(() => path.join(path.resolve(deps.storage.getBackupDir()), IMPORT_FOLDER)),

    // Under the names `packs` reads: upload-<owner>-<id>.tmp.
    packUploads: createPieceUploads(packDir),

    packs: {
      async sweepStaged(maxAgeMs) {
        // Files that never finished arriving, and files no server took.
        return sweepOld(packDir(), (name) => PACK_FILE.test(name), maxAgeMs);
      },

      async stagedIndex(uploadId, owner) {
        const file = stagedFile(uploadId, owner);
        if (!(await isThere(file))) return null;
        return readZipEntryText(file, MRPACK_INDEX, MRPACK_INDEX_MAX_BYTES);
      },

      async keep(uploadId, owner) {
        await rename(stagedFile(uploadId, owner), keptFile(uploadId, owner));
      },

      async kept(owner) {
        const prefix = `pack-${assertUploadOwner(owner)}-`;
        let names: string[];
        try {
          names = await readdir(packDir());
        } catch (err) {
          if (isMissing(err)) return [];
          throw err;
        }
        const kept: Array<{ id: string; at: number }> = [];
        for (const name of names) {
          if (!name.startsWith(prefix) || !KEPT_FILE.test(name)) continue;
          const seen = await stat(path.join(packDir(), name)).catch(() => null);
          if (seen) kept.push({ id: name.slice(prefix.length, -".mrpack".length), at: seen.mtimeMs });
        }
        return kept.sort((a, b) => a.at - b.at).map((pack) => pack.id);
      },

      async open(uploadId, owner) {
        let handle;
        try {
          handle = await open(keptFile(uploadId, owner), "r");
        } catch (err) {
          if (isMissing(err)) return null;
          throw err;
        }
        return nodeStreamToWeb(handle.createReadStream());
      },

      async remove(uploadId, owner) {
        await rm(keptFile(uploadId, owner), { force: true });
      },
    },
  };
}
