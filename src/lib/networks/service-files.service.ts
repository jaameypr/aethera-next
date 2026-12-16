import "server-only";

import type { FolderEntry, FolderList, TextRead } from "@/host/protocol/cloudnet-files";
import { NO_FILE_VERSION, seenVersion } from "@/host/protocol/cloudnet-files";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import { TRANSFER_MAX_BYTES } from "@/host/protocol/messages";
import { badRequest, HttpError } from "@/lib/api/errors";
import { assertCloudnetReachable, cloudnetDiskOrder } from "@/lib/nodes/cloudnet.service";
import { assertTransferRoom, receiveForOrder, sendForOrder, type TransferPurpose } from "@/lib/nodes/transfer";
import { loggedOrder, type ServicePlace } from "./service-disk";

/**
 * The files of a static service (#60): its folder on its node, through the
 * node's files helper. A path is one that servicePathOf made. The node
 * checks each again, follows no link, and never shows CloudNet's own folder
 * in it. Names and texts are whatever its plugins wrote: shown as text only.
 */

/** An entry as the file manager takes it (components/files/file-source.ts), and what it is besides a file or a folder. */
export interface ServiceFile {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
  /** A link, a pipe or a device: the panel neither opens nor follows it. */
  special?: true;
}

const under = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

function fileOf(folder: string, e: FolderEntry): ServiceFile {
  const at = new Date(e.modifiedAt);
  return {
    name: e.name,
    path: under(folder, e.name),
    isDirectory: e.kind === "folder",
    size: e.size,
    modifiedAt: Number.isNaN(at.getTime()) ? new Date(0).toISOString() : at.toISOString(),
    ...(e.kind === "link" || e.kind === "other" ? { special: true as const } : {}),
  };
}

/** What one folder holds: the folders first, each kind by name. `truncated`: there is more than is listed. */
export async function listServiceFolder(
  { node, service }: ServicePlace,
  folder: string,
): Promise<{ entries: ServiceFile[]; truncated: boolean }> {
  const list = await cloudnetDiskOrder<FolderList>(node.id, "cloudnet.files.list", { service: service.name, path: folder });
  const entries = list.entries
    .map((e) => fileOf(folder, e))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, "en", { numeric: true }));
  return { entries, truncated: list.truncated };
}

export function readServiceFile({ node, service }: ServicePlace, path: string): Promise<TextRead> {
  return cloudnetDiskOrder<TextRead>(node.id, "cloudnet.files.read", { service: service.name, path });
}

function seenOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return seenVersion(value);
  } catch {
    throw badRequest("seen is not the version of a file");
  }
}

/**
 * Saves a text. With `seen`, only over the file that has this version
 * (FILE_CHANGED for another one), or, with "none", where there is none.
 */
export async function writeServiceFile(
  place: ServicePlace,
  userId: string,
  path: string,
  content: unknown,
  seen: unknown,
): Promise<{ version: string }> {
  if (typeof content !== "string") throw badRequest("content must be a text");
  if (Buffer.byteLength(content) > TEXT_FILE_MAX_BYTES) throw new HttpError(413, "The text is larger than a text file may be", "TOO_LARGE");
  const version = seenOf(seen);
  return loggedOrder(
    place,
    "NETWORK_FILE_WRITTEN",
    userId,
    { path, size: Buffer.byteLength(content), ...(version === NO_FILE_VERSION ? { made: true } : {}) },
    () =>
      cloudnetDiskOrder<{ version: string }>(place.node.id, "cloudnet.files.write", {
        service: place.service.name,
        path,
        content,
        ...(version !== undefined ? { seen: version } : {}),
      }),
  );
}

/** Puts `stream`, of `size` bytes, in place as a file: whole, or not at all. The stream is let go of whatever happens. */
export async function putServiceFile(
  place: ServicePlace,
  userId: string,
  path: string,
  stream: ReadableStream<Uint8Array>,
  size: number,
): Promise<void> {
  let taken = false;
  try {
    await loggedOrder(place, "NETWORK_FILE_WRITTEN", userId, { path, size }, () => {
      taken = true;
      return sendForOrder(place.node.id, stream, { kind: "user-upload", userId }, ({ transfer }) =>
        cloudnetDiskOrder<void>(place.node.id, "cloudnet.files.upload", { service: place.service.name, path, transfer, size }),
      );
    });
  } finally {
    if (!taken) await stream.cancel().catch(() => {});
  }
}

export async function makeServiceFolder(place: ServicePlace, userId: string, path: string): Promise<void> {
  await loggedOrder(place, "NETWORK_FOLDER_CREATED", userId, { path }, () =>
    cloudnetDiskOrder<void>(place.node.id, "cloudnet.files.mkdir", { service: place.service.name, path }),
  );
}

export async function moveServiceFile(place: ServicePlace, userId: string, from: string, to: string): Promise<void> {
  if (to === from || to.startsWith(`${from}/`)) {
    throw new HttpError(400, "A folder cannot be moved into itself", "PATH_INVALID");
  }
  await loggedOrder(place, "NETWORK_FILE_MOVED", userId, { path: from, to }, () =>
    cloudnetDiskOrder<void>(place.node.id, "cloudnet.files.rename", { service: place.service.name, from, to }),
  );
}

/** Deletes a file, a folder with all that is in it, or a link (never what it leads to). */
export async function removeServiceFile(place: ServicePlace, userId: string, path: string): Promise<void> {
  await loggedOrder(place, "NETWORK_FILE_DELETED", userId, { path }, () =>
    cloudnetDiskOrder<void>(place.node.id, "cloudnet.files.remove", { service: place.service.name, path }),
  );
}

const downloadPurpose = (userId: string): TransferPurpose => ({ kind: "user-download", userId });

/** Throws what a download would be refused with now: a browser shows nothing of a refusal. */
export async function checkServiceDownload({ node }: ServicePlace, userId: string): Promise<void> {
  await assertCloudnetReachable(node.id);
  assertTransferRoom(node.id, downloadPurpose(userId));
}

/** A file as it is, or a folder ("" for all of it) as a .tar.gz, under the name the browser saves it as. */
export async function downloadServiceFile(
  { node, service }: ServicePlace,
  userId: string,
  path: string,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null; filename: string }> {
  await assertCloudnetReachable(node.id);
  const { stream, size } = await receiveForOrder(node.id, downloadPurpose(userId), { maxBytes: TRANSFER_MAX_BYTES }, ({ transfer }) =>
    cloudnetDiskOrder<void>(node.id, "cloudnet.files.download", { service: service.name, path, transfer }),
  );
  const name = path.split("/").pop() || service.name;
  // The node says a file's size first; an archive's nobody knows before it is made.
  return { stream, size, filename: size === null ? `${name}.tar.gz` : name };
}
