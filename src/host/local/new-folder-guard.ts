import { lstat } from "node:fs/promises";
import path from "node:path";

import { HostError } from "../errors";
import type { ServerRef } from "../types";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { setAsideByMove } from "./move-marker";

async function isThere(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
      throw err;
    },
  );
}

/**
 * Refuses to make the folder of a server that has none here while its files
 * may be elsewhere here: set aside by a move (".aethera-left-<move id>",
 * marked for the server), or in a folder of the older naming that another
 * server could claim as well. Making it would start the server with an
 * empty folder, a new world beside the one that is there.
 *
 * Asked before anything makes the folder: a container's deploy, and the
 * first file written into it (a start writes server.properties first).
 */
export async function refuseNewServerFolder(deps: LocalHostDeps, server: ServerRef): Promise<void> {
  const dir = await deps.storage.resolveServerDataPath(
    server.projectKey,
    server.identifier,
    olderFolderCheck(deps, server),
  );
  if (await isThere(dir)) return;
  if (await setAsideByMove(deps.storage.getDataDir(), server)) {
    throw new HostError("REFUSED", "The server's files were set aside by a move; confirm the move or go back first");
  }
  // Which server the folder is, an admin says by giving it that server's name.
  const rival =
    deps.olderFolderRival && (await isThere(path.join(deps.storage.getDataDir(), server.identifier)))
      ? await deps.olderFolderRival(server)
      : null;
  if (rival) {
    const folder = `${server.projectKey}-${server.identifier}`;
    throw new HostError(
      "REFUSED",
      `The folder "${server.identifier}" of the older naming could be this server's or server ` +
        `${rival.projectKey}/${rival.identifier}'s, so the server is not started (it would start with a new, ` +
        `empty world). If the folder is this server's, rename it to "${folder}"; if it is not, make an empty ` +
        "folder of that name.",
    );
  }
}
