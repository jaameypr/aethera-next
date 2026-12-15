import "server-only";

import { BackupModel } from "@/lib/db/models/backup";
import { NodeModel } from "@/lib/db/models/node";
import { ServerModel } from "@/lib/db/models/server";
import type { IServerMove } from "@/lib/db/models/server-move";
import { canonicalObjectId } from "@/lib/db/object-id";
import { badRequest } from "@/lib/api/errors";
import { HostError } from "@/host/errors";
import type { Host, ServerRef } from "@/host/types";
import { hostFor, isLocalHost, LOCAL_HOST_ID, onHost } from "@/lib/hosts";
import { isOnline } from "@/lib/nodes/presence";
import { isRemovedNode } from "@/lib/nodes/node.service";
import { syncAutonomy } from "@/lib/nodes/alone";
import { folderKeyOf, isFolderKeyTaken } from "@/lib/services/server-folders.service";
import { isPortKeyTaken, keysHeldByOthers, keysOn, keysSharedFromBefore, portTakenRefusal } from "@/lib/services/port-reservations";
import type { PublishedPort } from "@/host/rules/ports";

/** The hosts a move runs on, and the records (the server's, its backups') put on one of them. */

export function hostOf(id: string): Host {
  return hostFor(id === LOCAL_HOST_ID ? null : { host: id });
}

export function reachable(id: string): boolean {
  return id === LOCAL_HOST_ID || isOnline(id);
}

export function hostIdOf(record: { host?: string | null }): string {
  return isLocalHost(record) ? LOCAL_HOST_ID : (record.host as string);
}

/** A node that was revoked: it holds nothing of the panel's any more. */
export async function hostRevoked(id: string): Promise<boolean> {
  return id !== LOCAL_HOST_ID && (await isRemovedNode(id));
}

export function assertReachable(id: string): void {
  if (!reachable(id)) throw new HostError("HOST_UNREACHABLE", "The host cannot be reached right now");
}

/** The server's folder on the target: always named the new way. */
export function targetFolder(move: Pick<IServerMove, "projectKey" | "identifier">): string {
  return `${move.projectKey}-${move.identifier}`;
}

/**
 * Whether a backup record refers to an archive on a host, as its place or
 * as one of its copies: such an archive is never removed.
 */
export async function archiveReferenced(hostId: string, recordPath: string): Promise<boolean> {
  const local = hostId === LOCAL_HOST_ID;
  return !!(await BackupModel.exists({
    $or: [
      { ...onHost(hostId), path: recordPath },
      { copies: { $elemMatch: { host: local ? { $in: [null, LOCAL_HOST_ID] } : hostId, path: recordPath } } },
    ],
  }));
}

/** The update that puts a record (server or backup) on a host. */
export function toHost(id: string, more: { set?: Record<string, unknown>; unset?: Record<string, 1> } = {}) {
  const set = { ...(id === LOCAL_HOST_ID ? {} : { host: id }), ...more.set };
  const unset = { ...(id === LOCAL_HOST_ID ? { host: 1 as const } : {}), ...more.unset };
  return {
    ...(Object.keys(set).length ? { $set: set } : {}),
    ...(Object.keys(unset).length ? { $unset: unset } : {}),
  };
}

/**
 * Puts the server's record (as `filter` finds it) on a host, with the folder
 * key it has there. Should another server's record hold that key (the two
 * shared the name before keys existed), the record goes there without one
 * rather than not at all: a move, or going back, never fails on it, and the
 * panel's start lists such pairs.
 *
 * In the same write the record reserves `ports` there (see
 * port-reservations): while it is marked it holds them already, unless the
 * keys were settled for an end whose write then failed. One another server
 * reserves meanwhile refuses the switch (409 PORT_IN_USE through the move's
 * failure) when `ports.taken` is "refuse": the move's own switch to the
 * target, which then fails before it. A switch back to a host the server was
 * on ("without") goes all the same, without that key, and says so: it must
 * not be stuck where it cannot stay. There it goes without a port it shares
 * with another server from before keys existed too, and that is no port
 * taken from it: neither reserves such a port, and both start.
 */
export async function serverToHost(
  filter: Record<string, unknown>,
  id: string,
  move: Pick<IServerMove, "projectKey" | "identifier">,
  more: { set?: Record<string, unknown>; unset?: Record<string, 1> } = {},
  ports: { list: readonly PublishedPort[]; taken: "refuse" | "without" } = { list: [], taken: "refuse" },
): Promise<{ matchedCount: number; leftOut: string[] }> {
  let folderKey: string | undefined = folderKeyOf({ projectKey: move.projectKey, identifier: move.identifier, host: id });
  let asked = keysOn(id, ports.list);
  if (ports.taken === "without") {
    const shared = new Set(await keysSharedFromBefore(filter._id as string, asked));
    asked = asked.filter((key) => !shared.has(key));
  }
  let keys = asked;
  for (;;) {
    const update = toHost(
      id,
      folderKey
        ? { ...more, set: { ...more.set, folderKey } }
        : { ...more, unset: { ...more.unset, folderKey: 1 } },
    );
    try {
      const written = await ServerModel.updateOne(filter, {
        ...update,
        ...(keys.length ? { $addToSet: { portKeys: { $each: keys } } } : {}),
      });
      // The keys it went there without: a port of it is another server's there (its start must not take it).
      return { matchedCount: written.matchedCount, leftOut: asked.filter((key) => !keys.includes(key)) };
    } catch (err) {
      if (folderKey && isFolderKeyTaken(err)) {
        console.warn(`[move] The folder key ${folderKey} is another server's: the server is put there without one`);
        folderKey = undefined;
        continue;
      }
      if (keys.length && isPortKeyTaken(err) && ports.taken === "without") {
        const held = new Set(await keysHeldByOthers(filter._id as string, keys));
        const free = keys.filter((key) => !held.has(key));
        console.warn(
          `[move] A port of server ${String(filter._id)} on ${id} is another server's now ` +
            `(${keys.filter((key) => held.has(key)).join(", ") || keys.join(", ")}): it is put back there without reserving it`,
        );
        // Taken and given free again meanwhile: none, rather than trying for ever.
        keys = free.length < keys.length ? free : [];
        continue;
      }
      if (isPortKeyTaken(err)) throw portTakenRefusal(err, ports.list);
      throw err;
    }
  }
}

export function refOf(move: IServerMove): ServerRef {
  return { id: move.serverId.toString(), projectKey: move.projectKey, identifier: move.identifier };
}

export function normaliseHost(value: unknown): string {
  if (value === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  const id = canonicalObjectId(value);
  if (!id) throw badRequest("Not a host");
  return id;
}

export async function hostName(id: string): Promise<string> {
  if (id === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  const node = await NodeModel.findById(id).select("name").lean<{ name?: string }>();
  return node?.name ?? id;
}

export function syncLater(hostId: string): void {
  if (hostId === LOCAL_HOST_ID) return;
  void syncAutonomy(hostId).catch((err) => console.warn(`[move] Sending node ${hostId} its list failed:`, err));
}

/** Each copied archive's record to the target (or back), as far as it is not there yet. */
export async function switchBackups(move: IServerMove, way: "forward" | "back"): Promise<void> {
  for (const backup of move.backups) {
    if (!backup.copied) continue;
    const [fromHost, fromPath, toHostId, toPath] =
      way === "forward"
        ? [backup.fromHost, backup.fromPath, backup.toHost, backup.toPath]
        : [backup.toHost, backup.toPath, backup.fromHost, backup.fromPath];
    await BackupModel.updateOne(
      { _id: backup.backupId, ...onHost(fromHost), path: fromPath },
      toHost(toHostId, { set: { path: toPath } }),
    );
  }
}
