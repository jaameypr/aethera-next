import "server-only";

import path from "node:path";
import * as orchestrator from "@/lib/docker/orchestrator";
import * as storage from "@/lib/docker/storage";
import { HostError } from "@/host/errors";
import { assertPlainName, isInsideDir } from "@/host/paths";
import { createLocalHost, createPanelStore, LOCAL_HOST_ID } from "@/host/local";
import { isNodeId } from "@/host/protocol/messages";
import type { Host, PanelStore, ServerRef } from "@/host/types";
import { createRemoteHost } from "@/lib/nodes/remote-host";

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
  return (localHost ??= createLocalHost({
    docker: orchestrator,
    storage,
    // Only the database knows whether another server could claim a folder of
    // the older naming. Loaded when asked: the rule needs the hosts too.
    olderFolder: async (server) =>
      (await import("@/lib/services/server-folders.service")).mayUseOlderFolder(server),
  }));
}

const remoteHosts = new Map<string, Host>();

/**
 * The host a server or a backup is on. No value means the local host; a
 * node's id, that node (each call an order to its runner, see remote-host).
 */
export function hostFor(record: { host?: string | null } | null | undefined): Host {
  const id = record?.host;
  if (!id || id === LOCAL_HOST_ID) return getLocalHost();
  if (isNodeId(id)) {
    let host = remoteHosts.get(id);
    if (!host) {
      host = createRemoteHost(id);
      remoteHosts.set(id, host);
    }
    return host;
  }
  throw new HostError("HOST_UNREACHABLE", `Host "${id}" is not known to this panel`);
}

/**
 * The database filter for the servers on a host. A server without a host is
 * on the local one (null also matches "not set").
 */
export function onHost(hostId: string | null | undefined): { host: string | { $in: (string | null)[] } } {
  return !hostId || hostId === LOCAL_HOST_ID ? { host: { $in: [null, LOCAL_HOST_ID] } } : { host: hostId };
}

/** Whether a record is on the machine the panel runs on. */
export function isLocalHost(record: { host?: string | null } | null | undefined): boolean {
  return !record?.host || record.host === LOCAL_HOST_ID;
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

// ---------------------------------------------------------------------------
// The panel's own store
//
// What the panel keeps on its own machine without it belonging to a server.
// The record of an upload keeps what it always kept, the full path of the
// file; the store names a file by its name alone. The two are converted here.
// ---------------------------------------------------------------------------

let store: PanelStore | null = null;

/** User uploads, and modpack files on their way into a new server. */
export function panelStore(): PanelStore {
  return (store ??= createPanelStore({ storage }));
}

const OUTSIDE_UPLOADS = "File path is outside the upload directory";

function localUploadDir(): string {
  return path.resolve(storage.getUploadDir());
}

/** The path the record of an upload stores for its file. */
export function localUploadPath(name: string): string {
  return path.join(localUploadDir(), assertPlainName(name));
}

/**
 * The file of an upload as the store names it. Refuses a record whose path is
 * not a file directly in the upload directory.
 */
export function uploadName(file: { storagePath: string }): string {
  const resolved = path.resolve(file.storagePath);
  if (!path.isAbsolute(file.storagePath) || path.dirname(resolved) !== localUploadDir()) {
    throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_UPLOADS);
  }
  return assertPlainName(path.basename(resolved));
}
