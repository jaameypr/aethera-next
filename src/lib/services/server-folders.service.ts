import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ServerModel } from "@/lib/db/models/server";
import { ServerMoveModel } from "@/lib/db/models/server-move";
import { HttpError, badRequest } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
import { SERVER_MOVING, SERVER_MOVING_MESSAGE } from "@/lib/services/server-move-gate";
// A cycle (server-routing takes this file's lock), used only inside functions.
import { assertRouteNameFree } from "@/lib/routing/server-routing.service";
import type { ServerRef } from "@/host/types";

/**
 * The names a server has on its host.
 *
 * A server's folder in the host's data directory, and its container, are
 * named `<project key>-<identifier>`. Servers of an older naming have a
 * folder named `<identifier>` alone, which the host still uses (and renames to
 * the new name on the server's next start) when it can belong to that server
 * only. Project keys and identifiers both may hold "-", so two servers of
 * different projects can arrive at the same name: that is refused for a new
 * server, and an older folder that two servers could claim is used by none.
 */

export const IDENTIFIER_TAKEN = "IDENTIFIER_TAKEN";

/** What the create pages allow for an identifier: what the main wizard always allowed. */
export const IDENTIFIER_MAX_LENGTH = 40;
const IDENTIFIER = new RegExp(`^[a-z0-9-]{1,${IDENTIFIER_MAX_LENGTH}}$`);

/**
 * The identifier a server is created with: what was sent, trimmed and in
 * lower case (as the database has always stored it), and then as the wizard
 * allows it. Anything else is refused with 400.
 */
export function normaliseIdentifier(value: unknown): string {
  const identifier = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!IDENTIFIER.test(identifier)) {
    throw badRequest(
      `The identifier must be 1 to ${IDENTIFIER_MAX_LENGTH} characters: lower-case letters, digits and hyphens`,
    );
  }
  return identifier;
}

const folderOf = (server: { projectKey: string; identifier: string }) =>
  `${server.projectKey}-${server.identifier}`;

/**
 * A server's folder on its host as one text, `<host>:<folder name>`, with
 * "local" for the panel's machine. The database keeps it unique (the index
 * on `folderKey`): no two servers of a host have one folder.
 */
export function folderKeyOf(server: { projectKey: string; identifier: string; host?: string | null }): string {
  return `${server.host || LOCAL_HOST_ID}:${folderOf(server)}`;
}

/** Whether an error is the database refusing a second server with a folder key. */
export function isFolderKeyTaken(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string } | null;
  return e?.code === 11000 && (!!e.keyPattern?.folderKey || /folderKey/.test(e.message ?? ""));
}

/** The folder name of a stored server, worked out by the database. */
const STORED_FOLDER = { $concat: ["$projectKey", "-", "$identifier"] };

function onHost(host: string | null | undefined) {
  // A server without a host is on the local one (null also matches "not set").
  return !host || host === LOCAL_HOST_ID ? { $in: [null, LOCAL_HOST_ID] } : host;
}

/**
 * The servers whose names count on a host: those on it, and those on their
 * way to it (a move puts the server's folder there under its name).
 */
function namesOnHost(host: string | null | undefined) {
  return { $or: [{ host: onHost(host) }, { "move.to": host || LOCAL_HOST_ID }] };
}

/**
 * Whether a move holds the folder name `folder` on a host: while it runs or
 * goes back, and while a cleanup of it waits there for the host. On the
 * target that is the folder it placed (until it is set aside), on the source
 * the folder it came from (until it is set aside or the server runs there
 * again). Another server with that name would be the one the cleanup finds.
 * The moves of `exceptServerId` itself do not count.
 */
async function moveHoldsName(
  host: string | null | undefined,
  folder: string,
  exceptServerId?: string,
): Promise<boolean> {
  const id = host || LOCAL_HOST_ID;
  const underWay = { state: { $in: ["moving", "reverting"] as const } };
  const held = await ServerMoveModel.exists({
    ...(exceptServerId ? { serverId: { $ne: new mongoose.Types.ObjectId(exceptServerId) } } : {}),
    $or: [
      {
        to: id,
        $expr: { $eq: [STORED_FOLDER, folder] },
        $or: [underWay, { pending: { $in: ["setAsideOnTarget", "removeTargetContainer"] } }],
      },
      {
        from: id,
        $and: [
          { $or: [{ $expr: { $eq: [STORED_FOLDER, folder] } }, { sourceFolder: folder }] },
          { $or: [underWay, { pending: { $in: ["setAside", "restartOnSource", "restoreAsideOnSource"] } }] },
        ],
      },
    ],
  });
  return !!held;
}

const lockState = globalThis as typeof globalThis & {
  __aetheraServerNameLocks?: Map<string, Promise<unknown>>;
};
const nameLocks = (lockState.__aetheraServerNameLocks ??= new Map());

/**
 * Runs `work` alone among the creates of servers on one host: the check of
 * the names, the insert and the new folder happen as one step. The panel is
 * one process (on globalThis, so copies of this module in several bundles
 * share it). Behind it, the database refuses a second server with the same
 * folder on a host (the unique folder key).
 */
export async function withServerNamesLock<T>(
  host: string | null | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const key = host || LOCAL_HOST_ID;
  const before = nameLocks.get(key) ?? Promise.resolve();
  const result = before.then(work, work);
  const tail = result.catch(() => {});
  nameLocks.set(key, tail);
  try {
    return await result;
  } finally {
    if (nameLocks.get(key) === tail) nameLocks.delete(key);
  }
}

/**
 * Refuses (409, SERVER_MOVING) a server that is not on `host` any more: a
 * change of it that waited for `host`'s lock (withServerNamesLock), and is
 * checked there, would be written on another host. A move took it there
 * meanwhile; asked again, the change is checked where it is now.
 */
export function assertStillOn(server: { host?: string | null }, host: string | null | undefined): void {
  if ((server.host || LOCAL_HOST_ID) !== (host || LOCAL_HOST_ID)) {
    throw new HttpError(409, SERVER_MOVING_MESSAGE, SERVER_MOVING);
  }
}

/**
 * Refuses (409, IDENTIFIER_TAKEN) a new server whose folder or container
 * another server of the host has, or could have under the older naming, and
 * one whose own older name is another server's folder. Says neither whose
 * name it is nor in which project: that may be one the asker cannot see.
 */
export async function assertServerNamesFree(server: {
  projectKey: string;
  identifier: string;
  host?: string | null;
}): Promise<void> {
  await connectDB();
  const folder = folderOf(server);

  const other = await ServerModel.exists({
    $and: [
      namesOnHost(server.host),
      {
        $or: [
          // The same folder and container name.
          { $expr: { $eq: [STORED_FOLDER, folder] } },
          // A server of the older naming (made before the change) whose
          // folder is named like this one. A new server itself never uses
          // such a folder, so its own identifier being another's folder name
          // is fine.
          { identifier: folder, ...CREATED_BEFORE_THE_CHANGE },
        ],
      },
    ],
  });
  if (other || (await moveHoldsName(server.host, folder))) {
    throw new HttpError(
      409,
      `The identifier "${server.identifier}" cannot be used in this project: ` +
        "another server of the host has, or may have, a folder of that name",
      IDENTIFIER_TAKEN,
    );
  }
}

/**
 * Servers created before this have, or may have, a folder of the older
 * naming: the first release with project-scoped folders (v0.0.1). A server
 * created after it never had one. A record without a creation time counts
 * as older.
 */
export const OLDER_NAMING_UNTIL = new Date("2026-06-02T14:04:08Z");

const CREATED_BEFORE_THE_CHANGE = {
  $or: [{ createdAt: { $lt: OLDER_NAMING_UNTIL } }, { createdAt: null }],
};

/**
 * Whether a server may use the folder of the older naming, `<identifier>`.
 * Only a stored server created before the naming changed can claim one, and
 * only when it is the one such server with that identifier on the host and
 * the folder is no server's current folder. When another server could claim
 * it as well, a warning names both and the folder is left where it is; the
 * server is not started then (see olderFolderRival).
 */
export async function mayUseOlderFolder(ref: ServerRef): Promise<boolean> {
  const claim = await olderFolderClaim(ref);
  if (claim === "own" || claim === "none") return claim === "own";
  console.warn(
    `[server-folders] The folder "${ref.identifier}" of the older naming could belong to server ` +
      `${ref.projectKey}/${ref.identifier} or to server ${claim.projectKey}/${claim.identifier}: ` +
      "neither uses it, and it is left where it is",
  );
  return false;
}

/**
 * The other server that could claim the server's folder of the older naming
 * as well, when the server could claim it itself; otherwise null. Such a
 * server is not started (see LocalHostDeps.olderFolderRival).
 */
export async function olderFolderRival(ref: ServerRef): Promise<{ projectKey: string; identifier: string } | null> {
  const claim = await olderFolderClaim(ref);
  return claim === "own" || claim === "none" ? null : claim;
}

/**
 * Whose the folder of the older naming, `<identifier>`, may be: the
 * server's own, none of its business (created after the change, or not a
 * stored server), or another server's as well (that server).
 */
async function olderFolderClaim(
  ref: ServerRef,
): Promise<"own" | "none" | { projectKey: string; identifier: string }> {
  if (!mongoose.isValidObjectId(ref.id)) return "none";
  await connectDB();

  const own = await ServerModel.findOne({
    _id: ref.id,
    projectKey: ref.projectKey,
    identifier: ref.identifier,
  })
    .select("host createdAt")
    .lean<{ host?: string | null; createdAt?: Date | null }>();
  if (!own) return "none";
  // Created after the change: it never had such a folder.
  if (own.createdAt && new Date(own.createdAt) >= OLDER_NAMING_UNTIL) return "none";

  const other = await ServerModel.findOne({
    _id: { $ne: new mongoose.Types.ObjectId(ref.id) },
    host: onHost(own.host),
    $or: [
      // Another server that may have the same folder of the older naming.
      { identifier: ref.identifier, ...CREATED_BEFORE_THE_CHANGE },
      // A server whose current folder has that name.
      { $expr: { $eq: [STORED_FOLDER, ref.identifier] } },
    ],
  })
    .select("projectKey identifier")
    .lean<{ projectKey: string; identifier: string }>();
  return other ? { projectKey: other.projectKey, identifier: other.identifier } : "own";
}

/**
 * Logs a warning for every pair of stored servers that share a folder or
 * container name, or where one's folder is the other's older one. Nothing is
 * changed. Run when the panel starts.
 */
export async function reportSharedServerFolders(): Promise<void> {
  await connectDB();
  const servers = await ServerModel.find({})
    .select("projectKey identifier host createdAt")
    .lean<
      { projectKey: string; identifier: string; host?: string | null; createdAt?: Date | null }[]
    >();

  // By "<host>:<folder>": the servers whose folder it is, and those whose
  // folder of the older naming it may be (their containers are named the new
  // way: they share only the folder's name).
  const byName = new Map<string, { current: string[]; older: string[] }>();
  for (const server of servers) {
    const host = server.host || LOCAL_HOST_ID;
    const name = `${host}:${folderOf(server)}`;
    const entry = byName.get(name) ?? { current: [], older: [] };
    entry.current.push(`${server.projectKey}/${server.identifier}`);
    byName.set(name, entry);
  }
  // A folder of the older naming counts only where a server's folder has its
  // name, and only for a server made before the naming changed.
  for (const server of servers) {
    if (server.createdAt && new Date(server.createdAt) >= OLDER_NAMING_UNTIL) continue;
    const host = server.host || LOCAL_HOST_ID;
    const entry = byName.get(`${host}:${server.identifier}`);
    const who = `${server.projectKey}/${server.identifier}`;
    if (entry && !entry.current.includes(who) && !entry.older.includes(who)) entry.older.push(who);
  }

  for (const [name, { current, older }] of byName) {
    const folder = name.slice(name.indexOf(":") + 1);
    if (current.length > 1) {
      console.warn(
        `[server-folders] Servers ${current.join(", ")} share the folder and container name ` +
          `"${folder}". Nothing was changed.`,
      );
    }
    if (older.length > 0) {
      console.warn(
        `[server-folders] The folder "${folder}" of ${current.length > 1 ? "servers" : "server"} ${current.join(", ")} ` +
          "is named like the folder of the older naming (the identifier alone) that " +
          `${older.length > 1 ? "servers" : "server"} ${older.join(", ")} may have; they share no container name. ` +
          "Nothing was changed.",
      );
    }
  }
}

/** A server as Admin → System names it. */
export interface FolderServer {
  id: string;
  name: string;
  projectKey: string;
  identifier: string;
  /** Whether its container is up (starting, running or stopping): it uses the folder now. */
  running: boolean;
}

/** Servers of one host that share a folder name, as Admin → System lists them. */
export interface SharedFolderName {
  /** The host's id ("local" for the panel's machine). */
  host: string;
  folder: string;
  servers: FolderServer[];
}

/**
 * A server without its folder key that shares its folder name with no other
 * server, as Admin → System lists it: a move put it on its host while another
 * server held the key (a key that did not fit that server). The next start of
 * the panel gives each its own.
 */
export interface KeylessServer {
  host: string;
  folder: string;
  server: FolderServer;
  /** The server that holds its key, if one does. */
  heldBy: { projectKey: string; identifier: string } | null;
}

interface KeyedServer {
  _id: mongoose.Types.ObjectId;
  name?: string;
  projectKey: string;
  identifier: string;
  host?: string | null;
  folderKey?: string | null;
  status?: string;
}

/** The stored servers, by the folder key each should have. */
async function serversByFolderKey(): Promise<Map<string, KeyedServer[]>> {
  const servers = await ServerModel.find({})
    .select("name projectKey identifier host folderKey status")
    .lean<KeyedServer[]>();
  const byKey = new Map<string, KeyedServer[]>();
  for (const server of servers) {
    const key = folderKeyOf(server);
    byKey.set(key, [...(byKey.get(key) ?? []), server]);
  }
  return byKey;
}

const UP = new Set(["starting", "running", "stopping"]);

function folderServer(server: KeyedServer): FolderServer {
  return {
    id: server._id.toString(),
    name: server.name ?? "",
    projectKey: server.projectKey,
    identifier: server.identifier,
    running: UP.has(server.status ?? ""),
  };
}

function sharedOf(byKey: Map<string, KeyedServer[]>): SharedFolderName[] {
  const shared: SharedFolderName[] = [];
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    shared.push({
      host: list[0].host || LOCAL_HOST_ID,
      folder: folderOf(list[0]),
      servers: list.map(folderServer),
    });
  }
  return shared;
}

/** The folder names more than one server of a host has now (Admin → System). */
export async function sharedFolderNames(): Promise<SharedFolderName[]> {
  await connectDB();
  return sharedOf(await serversByFolderKey());
}

/**
 * The servers without a folder key that share their folder name with none
 * (Admin → System; those that share one are listed as shared). The database
 * keeps no other server from such a server's folder name until it has its key.
 */
export async function serversWithoutFolderKey(): Promise<KeylessServer[]> {
  await connectDB();
  const byKey = await serversByFolderKey();
  const holders = new Map<string, KeyedServer>();
  for (const list of byKey.values()) {
    for (const server of list) if (server.folderKey) holders.set(server.folderKey, server);
  }
  const keyless: KeylessServer[] = [];
  for (const [key, list] of byKey) {
    const [server] = list;
    if (list.length !== 1 || server.folderKey) continue;
    const holder = holders.get(key);
    keyless.push({
      host: server.host || LOCAL_HOST_ID,
      folder: folderOf(server),
      server: folderServer(server),
      heldBy: holder ? { projectKey: holder.projectKey, identifier: holder.identifier } : null,
    });
  }
  return keyless;
}

/**
 * Gives each stored server the folder key it should have. Run when the panel
 * starts: it brings servers stored before the key existed, or whose key no
 * longer fits them, under the unique index.
 *
 * Servers that share a folder name on a host (from before the rule against
 * it) get no key: they are said in the log and listed in Admin → System, and
 * nothing is renamed or moved. Once one of them is moved or deleted, the
 * other gets its key at the next start. A write that fails is logged and the
 * others go on.
 */
export async function assignFolderKeys(): Promise<{ assigned: number; shared: SharedFolderName[] }> {
  await connectDB();
  const byKey = await serversByFolderKey();
  const failed = (server: KeyedServer, err: unknown) =>
    console.error(
      `[server-folders] The folder key of server ${server.projectKey}/${server.identifier} could not be written:`,
      err,
    );

  // First the keys that do not fit, and those of shared names, go: none of
  // them is then in the way of a key written below.
  for (const [key, list] of byKey) {
    const wanted = list.length === 1 ? key : undefined;
    for (const server of list) {
      if (server.folderKey === undefined || server.folderKey === wanted) continue;
      try {
        await ServerModel.updateOne(
          { _id: server._id, folderKey: server.folderKey },
          { $unset: { folderKey: 1 } },
        );
        server.folderKey = undefined;
      } catch (err) {
        failed(server, err);
      }
    }
  }

  // The index itself, in case it could not be built while such keys were there.
  try {
    await ServerModel.createIndexes();
  } catch (err) {
    console.error("[server-folders] The index of folder keys could not be built:", err);
  }

  let assigned = 0;
  for (const [key, list] of byKey) {
    const [server] = list;
    if (list.length !== 1 || server.folderKey === key) continue;
    try {
      // A server created meanwhile has its key already: the index refuses the clash.
      await ServerModel.updateOne(
        { _id: server._id, folderKey: { $exists: false } },
        { $set: { folderKey: key } },
      );
      assigned++;
    } catch (err) {
      failed(server, err);
    }
  }

  const shared = sharedOf(byKey);
  if (shared.length > 0) {
    console.warn(
      `[server-folders] ${shared.length} folder name(s) are shared by more than one server of a host: ` +
        shared
          .map((s) => `"${s.folder}" on ${s.host} (${s.servers.map((x) => `${x.projectKey}/${x.identifier}`).join(", ")})`)
          .join("; ") +
        ". Nothing was renamed; these servers get no folder key until all but one of each are moved or deleted. " +
        "Admin → System lists them.",
    );
  }
  return { assigned, shared };
}

/**
 * Refuses (409, IDENTIFIER_TAKEN) moving a server to `host` when another
 * server there has, or may have, a folder of its name, as for a new server.
 * On the panel's own machine also when another server made before the
 * naming changed has the same identifier: that one's folder of the older
 * naming could then belong to either, and neither would use it. A server
 * that is to be reached there by `routeName` is refused (409,
 * ROUTE_NAME_TAKEN) when another server of the host has that name, or a move
 * keeps it for one (server-routing isRouteNameFree), and (409,
 * ROUTE_NAME_HELD) when it is held there for another project.
 */
export async function assertMoveNamesFree(
  server: { _id: { toString(): string }; projectKey: string; identifier: string; createdAt?: Date | null },
  host: string | null | undefined,
  routeName?: string | null,
): Promise<void> {
  if (routeName) await assertRouteNameFree(host, routeName, server._id.toString(), server.projectKey);
  await connectDB();
  const folder = folderOf(server);
  const local = !host || host === LOCAL_HOST_ID;
  const olderSelf = !server.createdAt || new Date(server.createdAt) < OLDER_NAMING_UNTIL;

  const other = await ServerModel.exists({
    _id: { $ne: new mongoose.Types.ObjectId(server._id.toString()) },
    $and: [
      namesOnHost(host),
      {
        $or: [
          { $expr: { $eq: [STORED_FOLDER, folder] } },
          { identifier: folder, ...CREATED_BEFORE_THE_CHANGE },
          ...(local && olderSelf ? [{ identifier: server.identifier, ...CREATED_BEFORE_THE_CHANGE }] : []),
        ],
      },
    ],
  });
  if (other || (await moveHoldsName(host, folder, server._id.toString()))) {
    throw new HttpError(
      409,
      `The server "${server.identifier}" cannot be moved there: ` +
        "another server of that host has, or may have, a folder of its name",
      IDENTIFIER_TAKEN,
    );
  }
}
