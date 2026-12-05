import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { ServerModel } from "@/lib/db/models/server";
import { HttpError, badRequest } from "@/lib/api/errors";
import { LOCAL_HOST_ID } from "@/lib/hosts";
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

/** What the wizard allows for an identifier. */
const IDENTIFIER = /^[a-z0-9-]{1,32}$/;

/**
 * The identifier a server is created with: what was sent, trimmed and in
 * lower case (as the database has always stored it), and then as the wizard
 * allows it. Anything else is refused with 400.
 */
export function normaliseIdentifier(value: unknown): string {
  const identifier = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!IDENTIFIER.test(identifier)) {
    throw badRequest(
      "The identifier must be 1 to 32 characters: lower-case letters, digits and hyphens",
    );
  }
  return identifier;
}

const folderOf = (server: { projectKey: string; identifier: string }) =>
  `${server.projectKey}-${server.identifier}`;

/** The folder name of a stored server, worked out by the database. */
const STORED_FOLDER = { $concat: ["$projectKey", "-", "$identifier"] };

function onHost(host: string | null | undefined) {
  // A server without a host is on the local one (null also matches "not set").
  return !host || host === LOCAL_HOST_ID ? { $in: [null, LOCAL_HOST_ID] } : host;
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
    host: onHost(server.host),
    $or: [
      // The same folder and container name.
      { $expr: { $eq: [STORED_FOLDER, folder] } },
      // A server of the older naming whose folder is named like this one.
      { identifier: folder },
      // A server whose folder has this server's identifier as its name.
      { $expr: { $eq: [STORED_FOLDER, server.identifier] } },
    ],
  });
  if (other) {
    throw new HttpError(
      409,
      `The identifier "${server.identifier}" cannot be used in this project: ` +
        "another server of the host has, or may have, a folder of that name",
      IDENTIFIER_TAKEN,
    );
  }
}

/**
 * Whether a server may use the folder of the older naming, `<identifier>`.
 * Only a server that is stored, and only when no other server of the host
 * could claim that folder: one with the same identifier, or one whose folder
 * has that name. When another could, a warning names both and the folder is
 * left where it is.
 */
export async function mayUseOlderFolder(ref: ServerRef): Promise<boolean> {
  if (!mongoose.isValidObjectId(ref.id)) return false;
  await connectDB();

  const own = await ServerModel.findOne({
    _id: ref.id,
    projectKey: ref.projectKey,
    identifier: ref.identifier,
  })
    .select("host")
    .lean<{ host?: string | null }>();
  if (!own) return false;

  const other = await ServerModel.findOne({
    _id: { $ne: new mongoose.Types.ObjectId(ref.id) },
    host: onHost(own.host),
    $or: [{ identifier: ref.identifier }, { $expr: { $eq: [STORED_FOLDER, ref.identifier] } }],
  })
    .select("projectKey identifier")
    .lean<{ projectKey: string; identifier: string }>();
  if (other) {
    console.warn(
      `[server-folders] The folder "${ref.identifier}" of the older naming could belong to server ` +
        `${ref.projectKey}/${ref.identifier} or to server ${other.projectKey}/${other.identifier}: ` +
        "neither uses it, and it is left where it is",
    );
    return false;
  }
  return true;
}

/**
 * Logs a warning for every pair of stored servers that share a folder or
 * container name, or where one's folder is the other's older one. Nothing is
 * changed. Run when the panel starts.
 */
export async function reportSharedServerFolders(): Promise<void> {
  await connectDB();
  const servers = await ServerModel.find({})
    .select("projectKey identifier host")
    .lean<{ projectKey: string; identifier: string; host?: string | null }[]>();

  const byName = new Map<string, string[]>();
  const add = (name: string, who: string) => {
    const list = byName.get(name) ?? [];
    if (!list.includes(who)) list.push(who);
    byName.set(name, list);
  };
  for (const server of servers) {
    const host = server.host || LOCAL_HOST_ID;
    const who = `${server.projectKey}/${server.identifier}`;
    add(`${host}:${folderOf(server)}`, who);
  }
  // A folder of the older naming counts only where a server's folder has its name.
  for (const server of servers) {
    const host = server.host || LOCAL_HOST_ID;
    const name = `${host}:${server.identifier}`;
    if (byName.has(name)) add(name, `${server.projectKey}/${server.identifier}`);
  }

  for (const [name, who] of byName) {
    if (who.length < 2) continue;
    console.warn(
      `[server-folders] Servers ${who.join(", ")} share the folder and container name ` +
        `"${name.slice(name.indexOf(":") + 1)}". Nothing was changed.`,
    );
  }
}
