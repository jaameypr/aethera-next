import "server-only";

import path from "node:path";
import * as orchestrator from "@/lib/docker/orchestrator";
import * as storage from "@/lib/docker/storage";
import { HostError } from "@/host/errors";
import { isInsideDir } from "@/host/paths";
import { createLocalHost, LOCAL_HOST_ID } from "@/host/local";
import type { Host, ServerRef } from "@/host/types";

/**
 * Where the panel gets its hosts from.
 *
 * A server (and a backup) is on a host. Without a value that is the local
 * host: the machine the panel itself runs on. Services do the database work
 * and the rules, and ask the host for everything that touches Docker or the
 * disk.
 */

export { LOCAL_HOST_ID };
export type { Host, ServerRef };

let localHost: Host | null = null;

/**
 * The machine the panel runs on.
 *
 * It is built on the panel's own Docker and storage modules, so the modules
 * and the self-update, which stay on the panel's machine, share one Docker
 * client with it. The host object itself holds no state.
 */
export function getLocalHost(): Host {
  return (localHost ??= createLocalHost({ docker: orchestrator, storage }));
}

/** The host a server or a backup is on. No value means the local host. */
export function hostFor(record: { host?: string | null } | null | undefined): Host {
  const id = record?.host;
  if (!id || id === LOCAL_HOST_ID) return getLocalHost();
  throw new HostError("HOST_UNREACHABLE", `Host "${id}" is not known to this panel`);
}

/** How a host is told which server a call is about. */
export function serverRef(server: {
  _id: { toString(): string };
  projectKey: string;
  identifier: string;
}): ServerRef {
  return {
    id: server._id.toString(),
    projectKey: server.projectKey,
    identifier: server.identifier,
  };
}

/**
 * The data folder that goes into the fingerprint of a server's container
 * settings (see config-fingerprint).
 *
 * The folder itself is the host's business. Its path is part of the
 * fingerprint only because it always was: leaving it out now would make every
 * existing container look as if its settings had changed.
 */
export function fingerprintDataDir(server: { projectKey: string; identifier: string }): string {
  return storage.getServerDataPath(server.projectKey, server.identifier);
}

// ---------------------------------------------------------------------------
// Backups of the local host
//
// A host names an archive by where it is inside its backup directory. The
// record of a backup on the local host keeps what it always kept: the full
// path of the archive on the panel's machine. The two are converted here, and
// only here does the panel know where the local backup directory is.
// ---------------------------------------------------------------------------

const OUTSIDE_BACKUPS = "Backup path is outside the backup directory";

/** The backup directory of the panel's machine. */
export function localBackupDir(): string {
  return path.resolve(storage.getBackupDir());
}

/** The path a backup record of the local host stores for an archive. */
export function localBackupPath(location: string): string {
  const dir = localBackupDir();
  const resolved = path.resolve(dir, location);
  if (path.isAbsolute(location) || resolved === dir || !isInsideDir(dir, resolved)) {
    throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_BACKUPS);
  }
  return resolved;
}

/**
 * The archive of a backup as its host names it. Refuses a record whose path
 * is not inside the backup directory.
 */
export function backupLocation(backup: { path: string }): string {
  const dir = localBackupDir();
  const file = path.resolve(backup.path);
  if (!path.isAbsolute(backup.path) || file === dir || !isInsideDir(dir, file)) {
    throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_BACKUPS);
  }
  return path.relative(dir, file).split(path.sep).join("/");
}
