import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, rename, statfs } from "node:fs/promises";
import path from "node:path";
import { locateArchive } from "./backups";
import { removeInside, sizeInside } from "./contained-file";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { hashOpened, listFolder, receiveFolder, sendFolder } from "./folder-transfer";
import { assertMovesFolder, removeMoveMarker, writeMoveMarker } from "./move-marker";
import { HostError } from "../errors";
import { cappedToTar, receiveExpect } from "../move-limits";
import { ASIDE_PREFIX, assertFolderName, assertMoveId, assertServerRef, STAGING_PREFIX } from "../paths";
import type { HostTransfer, ServerRef } from "../types";

/**
 * A server's folder from this machine to another host and back (a move,
 * design 6.7), as the local host does it. The data directory holds, besides
 * the servers' folders, the two folders of a move: what arrived for it
 * (".aethera-move-<move id>") and what was set aside on the source
 * (".aethera-left-<move id>"). Both start with a dot, which no server's folder
 * does. Nothing here removes anything but those two folders of a move; a
 * folder that is in the way is moved aside, never removed.
 *
 * A server's folder is marked for its move (move-marker.ts) before it is
 * listed, and the mark goes with it. A folder is set aside, or taken out
 * again, only if it carries the move's own mark: by then its name may be
 * another server's.
 */

export interface LocalTransferOptions {
  /** Bytes free on the disk a directory is on; statfs by default. */
  freeBytes?: (dir: string) => Promise<number>;
}

async function diskFree(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return Number(fs.bavail) * Number(fs.bsize);
}

async function lstatOrNull(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Gives `from` the name `to`, once: done already (only `to` is there) is
 * no error. REFUSED when both are there, NOT_FOUND when neither is.
 */
async function renameOnce(from: string, to: string, what: string): Promise<void> {
  const [here, there] = await Promise.all([lstatOrNull(from), lstatOrNull(to)]);
  if (here && there) throw new HostError("REFUSED", `${what}: both folders are there`);
  if (!here) {
    if (there) return;
    throw new HostError("NOT_FOUND", `${what}: the folder is not there`);
  }
  await rename(from, to);
}

export function createLocalTransfer(deps: LocalHostDeps, options: LocalTransferOptions = {}): HostTransfer {
  const freeBytes = options.freeBytes ?? diskFree;
  const dataDir = () => path.resolve(deps.storage.getDataDir());
  const receivedDir = (moveId: unknown) => path.join(dataDir(), `${STAGING_PREFIX}${assertMoveId(moveId)}`);
  const asideDir = (moveId: unknown) => path.join(dataDir(), `${ASIDE_PREFIX}${assertMoveId(moveId)}`);

  /** The server's folder as every other call of the local host finds it. */
  function serverDir(server: ServerRef): Promise<string> {
    assertServerRef(server);
    return deps.storage.resolveServerDataPath(server.projectKey, server.identifier, olderFolderCheck(deps, server));
  }

  /** Where a move puts the server's folder: always under the new naming. */
  function placedDir(server: ServerRef): string {
    assertServerRef(server);
    return path.resolve(deps.storage.getServerDataPath(server.projectKey, server.identifier));
  }

  return {
    async markServer(moveId, server) {
      const move = assertMoveId(moveId);
      const dir = await serverDir(server);
      await writeMoveMarker(dir, { move, project: server.projectKey, identifier: server.identifier });
    },

    async unmarkServer(moveId, server) {
      const move = assertMoveId(moveId);
      await removeMoveMarker(await serverDir(server), move, server);
    },

    listServer: async (server) => listFolder(await serverDir(server)),

    sendServer: async (server) => ({ stream: await sendFolder(await serverDir(server)), size: null }),

    async receiveServer(moveId, stream, options) {
      let target: string;
      let checked: { entries: number; bytes: number };
      try {
        target = receivedDir(moveId);
        // As a node's guard checks it: this machine as a move's target has none.
        checked = receiveExpect(options);
      } catch (err) {
        await stream.cancel().catch(() => {});
        throw err;
      }
      return receiveFolder(target, cappedToTar(stream, checked), { expect: checked, freeBytes });
    },

    listReceived: async (moveId) => listFolder(receivedDir(moveId)),

    async placeReceived(moveId, server) {
      const from = receivedDir(moveId);
      const to = placedDir(server);
      if (!(await lstatOrNull(from))?.isDirectory()) {
        throw new HostError("NOT_FOUND", "Nothing was received for this move");
      }
      let movedAside: string | null = null;
      if (await lstatOrNull(to)) {
        // A folder no server has (one a deleted server left): kept, under a
        // name no server can have, as a new server's start would keep it.
        const time = new Date().toISOString().replace(/[:.]/g, "-");
        movedAside = `.orphaned-${path.basename(to)}-${time}`;
        await rename(to, path.join(path.dirname(to), movedAside));
        console.log(`[transfer] ${to} belonged to no server and was moved to ${movedAside}`);
      }
      await rename(from, to);
      return { movedAside };
    },

    async withdrawPlaced(moveId, server) {
      const placed = placedDir(server);
      const back = receivedDir(moveId);
      if (!(await lstatOrNull(placed))) return;
      // Only the folder the move put there: by now the name may be another server's.
      await assertMovesFolder(placed, moveId, { server });
      if (await lstatOrNull(back)) {
        throw new HostError("REFUSED", "The folder of the move is there already: the server's folder stays in place");
      }
      // Under the move's own name first: only a folder of a move is ever removed.
      await rename(placed, back);
      await removeInside(back, []);
    },

    async discardReceived(moveId) {
      await removeInside(receivedDir(moveId), []);
    },

    async setAside(moveId, folder) {
      const from = path.join(dataDir(), assertFolderName(folder));
      const to = asideDir(moveId);
      // Only the folder that was marked for the move: by now the name may be
      // another server's. Once it is set aside only the move's own is there,
      // and that is done already.
      if (await lstatOrNull(from)) await assertMovesFolder(from, moveId, { folder });
      await renameOnce(from, to, "The server's folder cannot be set aside");
    },

    async restoreAside(moveId, folder) {
      const to = path.join(dataDir(), assertFolderName(folder));
      await renameOnce(asideDir(moveId), to, "The folder that was set aside cannot be put back");
    },

    async asideSize(moveId) {
      const dir = asideDir(moveId);
      if (!(await lstatOrNull(dir))) return null;
      return sizeInside(dir);
    },

    async removeAside(moveId) {
      await removeInside(asideDir(moveId), []);
    },

    async checksumArchive(location) {
      const file = locateArchive(deps.storage.getBackupDir(), location);
      // An archive is a plain file: a link in its place is not followed, a
      // pipe does not hold the host up.
      const handle = await open(
        file,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      ).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new HostError("NOT_FOUND", "The backup archive is not there");
        throw err;
      });
      try {
        const seen = await handle.stat();
        if (!seen.isFile()) throw new HostError("NOT_FOUND", "The backup archive is not there");
        const sha256 = await hashOpened(handle, seen.size);
        if (sha256 === null) throw new Error("The backup archive changed while it was read");
        return { size: seen.size, sha256 };
      } finally {
        await handle.close();
      }
    },
  };
}
