import "server-only";

import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import * as orchestrator from "@/lib/docker/orchestrator";
import * as storage from "@/lib/docker/storage";
import { HostError } from "@/host/errors";
import { assertPlainName, isInsideDir } from "@/host/paths";
import {
  createLocalHost,
  createPanelStore,
  engineId,
  listDataFolders,
  LOCAL_HOST_ID,
  volumeLabel,
  type DataFolder,
  type LocalHost,
} from "@/host/local";
import { sha256Hex } from "@/host/protocol/codec";
import { isNodeId } from "@/host/protocol/messages";
import { LOCAL_PROOF_LABEL, LOCAL_PROOF_VOLUME, localProofText } from "@/host/rules/local-node";
import type { Host, PanelStore, ServerRef } from "@/host/types";
import { isOnline } from "@/lib/nodes/presence";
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
export type { Host, ServerRef, DataFolder };

/**
 * Whether the panel's own machine takes no servers: set by a restore on a
 * machine where a runner runs already (AETHERA_LOCAL_HOST=off). That runner
 * is the machine's host then; two would manage the same Docker.
 */
export function localHostOff(): boolean {
  return process.env.AETHERA_LOCAL_HOST?.trim().toLowerCase() === "off";
}

let localHost: LocalHost | null = null;

/**
 * The machine the panel runs on.
 *
 * It is built on the panel's own Docker and storage modules, so the modules
 * and the self-update, which stay on the panel's machine, share one Docker
 * client with it. The host object itself holds no state.
 */
export function getLocalHost(): Host {
  return builtLocalHost();
}

function builtLocalHost(): LocalHost {
  return (localHost ??= createLocalHost(
    {
      docker: orchestrator,
      storage,
      // Only the database knows whether another server could claim a folder of
      // the older naming. Loaded when asked: the rule needs the hosts too.
      olderFolder: async (server) =>
        (await import("@/lib/services/server-folders.service")).mayUseOlderFolder(server),
      olderFolderRival: async (server) =>
        (await import("@/lib/services/server-folders.service")).olderFolderRival(server),
    },
    { hostId: "local" },
  ));
}

/**
 * Starts the routing of the panel's own machine: the kept wish is loaded,
 * and with a domain the router is made if it is missing and the routes file
 * refreshed. Nothing when the machine takes no servers (localHostOff()).
 */
export async function startLocalRouting(): Promise<void> {
  if (localHostOff()) return;
  await builtLocalHost().routing.start();
}

/**
 * Removes the port probes a check left on the panel's own machine when the
 * panel stopped in the middle of one (see the host's port-probe), and says
 * how many. Nothing when the machine takes no servers (localHostOff()): its
 * runner does it there.
 */
export async function removeLeftoverProbes(): Promise<number> {
  if (localHostOff()) return 0;
  return builtLocalHost().ports.removeLeftovers();
}

let ownEngineId: string | null = null;

/**
 * The id of the Docker the panel itself runs in, which says on which machine
 * it is: another one after the panel moved. Null while Docker does not
 * answer. The panel keeps its socket with AETHERA_LOCAL_HOST=off too, so
 * this is answered then as well.
 */
export async function panelEngineId(): Promise<string | null> {
  if (ownEngineId) return ownEngineId;
  try {
    ownEngineId = await engineId(await orchestrator.getDockerClient());
  } catch {
    // No Docker to ask: asked again the next time.
  }
  return ownEngineId;
}

/**
 * Whether who made this proof did so on the panel's own machine: the install
 * left a volume in the Docker there whose label is the hash of its nonce and
 * its install token (see rules/local-node). Only who controls that Docker
 * can, and nothing a runner merely says about its machine counts.
 */
export async function isPanelMachine(nonce: string, token: string): Promise<boolean> {
  let said: string | null;
  try {
    said = await volumeLabel(await orchestrator.getDockerClient(), LOCAL_PROOF_VOLUME, LOCAL_PROOF_LABEL);
  } catch {
    return false;
  }
  if (said === null || !/^[0-9a-f]{64}$/.test(said)) return false;
  return timingSafeEqual(Buffer.from(said, "hex"), Buffer.from(sha256Hex(localProofText(nonce, token)), "hex"));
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
// The places of a backup
//
// A backup's archive is on a host (the record's `host`, none for the local
// one) at a place there. The record of a local backup keeps the full path, as
// above; that of a node's backup keeps the archive's place in the node's
// backup folder ("<server id>/<file>"): the panel never knows the node's
// paths. A record may later name more places (`copies`); every reader takes
// the first it can reach, and a delete removes them all.
// ---------------------------------------------------------------------------

/** One place of a backup's archive: its host (none: the local one) and where it is there. */
export interface BackupPlace {
  host?: string;
  location: string;
}

/** What a record of a backup says of where its archive is. */
export interface BackupRecordPlaces {
  host?: string | null;
  path: string;
  copies?: { host?: string | null; path: string }[] | null;
}

/** An archive of a server on a node: "<server id>/<file>", a plain, visible name. */
const NODE_ARCHIVE = /^[0-9a-f]{24}\/(?!\.)[^/\\\u0000]{1,200}$/;

function nodeLocation(location: string): string {
  if (typeof location !== "string" || !NODE_ARCHIVE.test(location)) {
    throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_BACKUPS);
  }
  return location;
}

/** The path a record keeps for an archive at `location` on host `hostId`. */
export function recordPath(hostId: string | null | undefined, location: string): string {
  return isLocalHost({ host: hostId }) ? localBackupPath(location) : nodeLocation(location);
}

/** Where the archive a record keeps as `recordedPath` is on host `hostId`. */
export function placeLocation(hostId: string | null | undefined, recordedPath: string): string {
  return isLocalHost({ host: hostId }) ? backupLocation({ path: recordedPath }) : nodeLocation(recordedPath);
}

function place(hostId: string | null | undefined, recordedPath: string): BackupPlace | null {
  try {
    const location = placeLocation(hostId, recordedPath);
    return isLocalHost({ host: hostId }) ? { location } : { host: hostId as string, location };
  } catch {
    return null;
  }
}

/** Every place of a backup's archive, its own first. A path that is none is left out. */
export function backupPlaces(backup: BackupRecordPlaces): BackupPlace[] {
  return [
    place(backup.host, backup.path),
    ...(backup.copies ?? []).map((copy) => place(copy.host, copy.path)),
  ].filter((p): p is BackupPlace => p !== null);
}

export const BACKUP_HOST_AWAY = "The node this backup is on cannot be reached right now";

/**
 * The first place of a backup the panel can read now: the local host's, or
 * a node's that is online. HOST_UNREACHABLE while every node it is on is
 * away; OUTSIDE_SERVER_DIR when the record names no place at all.
 */
export function readablePlace(backup: BackupRecordPlaces): BackupPlace {
  const places = backupPlaces(backup);
  if (!places.length) throw new HostError("OUTSIDE_SERVER_DIR", OUTSIDE_BACKUPS);
  const reachable = places.find((p) => !p.host || isOnline(p.host));
  if (!reachable) throw new HostError("HOST_UNREACHABLE", BACKUP_HOST_AWAY);
  return reachable;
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

/**
 * The folders of the local data folder no server of this machine claims
 * (`claimed`: their folder names), with their size: what a move of the panel
 * offers to take along.
 */
export function localDataFolders(claimed: ReadonlySet<string>): Promise<DataFolder[]> {
  return listDataFolders(claimed);
}
