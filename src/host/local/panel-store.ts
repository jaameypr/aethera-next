import path from "node:path";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { HostError } from "../errors";
import { assertPlainName } from "../paths";
import type { PanelStore } from "../types";
import type { LocalHostDeps } from "./deps";
import { nodeStreamToWeb } from "./files";
import { appendChunk, sweepOld } from "./staging";

/**
 * The panel's own store on this machine: user uploads in the upload
 * directory, modpack files on their way into a server in a folder of the data
 * directory.
 *
 * Nothing here takes a path. An upload is named by one plain file name, a
 * modpack file by the id of its upload; both are checked before a path is
 * made of them.
 */

const UPLOAD_ID = /^[a-f0-9-]{36}$/i;
const PACK_FOLDER = ".mrpack-uploads";
const PACK_FILE = /^(upload-[a-f0-9-]{36}\.tmp|pack-[a-f0-9-]{36}\.mrpack)$/i;

export interface PanelStoreDeps {
  storage: Pick<LocalHostDeps["storage"], "getUploadDir" | "getDataDir">;
}

function isMissing(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "ENOENT";
}

async function readOrNull(file: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(file));
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

export function createPanelStore(deps: PanelStoreDeps): PanelStore {
  function uploadDir(): string {
    return path.resolve(deps.storage.getUploadDir());
  }

  function uploadFile(name: string): string {
    return path.join(uploadDir(), assertPlainName(name));
  }

  function packDir(): string {
    return path.join(path.resolve(deps.storage.getDataDir()), PACK_FOLDER);
  }

  function packId(uploadId: string): string {
    if (typeof uploadId !== "string" || !UPLOAD_ID.test(uploadId)) {
      throw new HostError("INVALID_NAME", "Not an upload id");
    }
    return uploadId;
  }

  /** A file that is still arriving. */
  function stagedFile(uploadId: string): string {
    return path.join(packDir(), `upload-${packId(uploadId)}.tmp`);
  }

  /** A file that has arrived and waits for its server. */
  function keptFile(uploadId: string): string {
    return path.join(packDir(), `pack-${packId(uploadId)}.mrpack`);
  }

  return {
    uploads: {
      async save(name, data) {
        const file = uploadFile(name);
        await mkdir(uploadDir(), { recursive: true });
        await writeFile(file, data);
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
    },

    packs: {
      async stageChunk(uploadId, index, data) {
        const file = stagedFile(uploadId);
        await mkdir(packDir(), { recursive: true });
        await appendChunk(file, index, data);
      },

      async sweepStaged(maxAgeMs) {
        // Files that never finished arriving, and files no server took.
        return sweepOld(packDir(), (name) => PACK_FILE.test(name), maxAgeMs);
      },

      async readStaged(uploadId) {
        return readOrNull(stagedFile(uploadId));
      },

      async keep(uploadId) {
        await rename(stagedFile(uploadId), keptFile(uploadId));
      },

      async read(uploadId) {
        return readOrNull(keptFile(uploadId));
      },

      async remove(uploadId) {
        await rm(keptFile(uploadId), { force: true });
      },
    },
  };
}
