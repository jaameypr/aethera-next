import "server-only";

import path from "node:path";

import { connectDB } from "@/lib/db/connection";
import { ServerModel } from "@/lib/db/models/server";
import { hostFor, serverRef, type Host, type ServerRef } from "@/lib/hosts";
import { assertNotMoving, whileWriting } from "@/lib/services/server-move-gate";
import type { FileNode } from "@/host/types";
import { TEXT_FILE_MAX_BYTES } from "@/host/limits";
import { HttpError, badRequest } from "@/lib/api/errors";
import { SERVER_FOLDER_ITSELF, SERVER_FOLDER_ITSELF_TEXT } from "@/host/rules/server-folder";
import { OUTSIDE_SERVER_DIR_TEXT } from "@/host/paths";
import { HostError } from "@/host/errors";
import { isOnline } from "@/lib/nodes/presence";
import { NODE_UNREACHABLE_MESSAGE } from "@/lib/nodes/remote-host";
import { assertTransferRoom } from "@/lib/nodes/transfer";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FileTreeNode {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: Date;
  children?: FileTreeNode[];
  /** A folder not all of whose entries are listed. */
  truncated?: boolean;
}

// ---------------------------------------------------------------------------
// The server's files are on its host
// ---------------------------------------------------------------------------

/**
 * The host a server's files are on, and the server as the host knows it.
 * A path is always given relative to the server's folder; the host works out
 * where that is and refuses a path that leaves it.
 */
async function filesOf(serverId: string): Promise<{ host: Host; ref: ServerRef }> {
  await connectDB();
  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  // A server on its way to another host: its folder is being copied.
  assertNotMoving(server);

  return { host: hostFor(server), ref: serverRef(server) };
}

function toTreeNode(node: FileNode): FileTreeNode {
  return {
    name: node.name,
    path: node.path,
    isDirectory: node.isDirectory,
    size: node.size,
    modifiedAt: new Date(node.modifiedAt),
    ...(node.children ? { children: node.children.map(toTreeNode) } : {}),
    ...(node.truncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// File tree
// ---------------------------------------------------------------------------

export async function getFileTree(serverId: string): Promise<FileTreeNode[]> {
  const { host, ref } = await filesOf(serverId);
  return (await host.files.tree(ref)).map(toTreeNode);
}

// ---------------------------------------------------------------------------
// File operations
// ---------------------------------------------------------------------------

export async function readFile(
  serverId: string,
  filepath: string,
): Promise<{ content: string; size: number }> {
  const { host, ref } = await filesOf(serverId);
  return host.files.read(ref, filepath);
}

export async function writeFile(
  serverId: string,
  filepath: string,
  content: string,
): Promise<void> {
  // `content` is what a client sent: checked before anything is touched.
  if (typeof content !== "string") throw badRequest("File content must be text");
  if (Buffer.byteLength(content, "utf-8") > TEXT_FILE_MAX_BYTES) {
    throw badRequest(
      `The file is larger than ${TEXT_FILE_MAX_BYTES / 1024 / 1024} MB and cannot be saved in the editor`,
    );
  }
  // A move marked meanwhile waits for it to end (whileWriting).
  await whileWriting(serverId, async () => {
    const { host, ref } = await filesOf(serverId);
    await host.files.write(ref, filepath, content);
  });
}

/** A server's folder, as a path given to it is resolved against: as its host resolves it against the real one. */
const FOLDER = "/server";

/**
 * Why a remove of `filepath` is refused before any host is asked, decided as
 * the host decides (resolveInside): the server's folder itself ("", ".",
 * "config/..": SERVER_FOLDER_ITSELF), or a path outside it, absolute, or
 * with a ".." in it (OUTSIDE_SERVER_DIR). A runner of before removes the
 * whole folder for any path that comes back to it, "../<folder>" too. A
 * backslash counts as a slash here: refused once too often is a name nobody
 * gives a file.
 */
function removeRefusal(filepath: string): HttpError | null {
  const given = filepath.replace(/\\/g, "/");
  const outside = new HttpError(400, OUTSIDE_SERVER_DIR_TEXT, "OUTSIDE_SERVER_DIR");
  if (given.includes("\0") || given.startsWith("/")) return outside;
  const resolved = path.posix.resolve(FOLDER, given);
  if (resolved === FOLDER) return new HttpError(400, SERVER_FOLDER_ITSELF_TEXT, SERVER_FOLDER_ITSELF);
  if (!resolved.startsWith(`${FOLDER}/`) || given.split("/").includes("..")) return outside;
  return null;
}

export async function deleteFile(
  serverId: string,
  filepath: string,
): Promise<void> {
  // Refused here before any host is asked: a runner of before would remove
  // the whole folder, the server's world with it.
  const refused = removeRefusal(filepath);
  if (refused) throw refused;
  await whileWriting(serverId, async () => {
    const { host, ref } = await filesOf(serverId);
    await host.files.remove(ref, filepath);
  });
}

export async function uploadFile(
  serverId: string,
  filepath: string,
  file: File,
  userId?: string,
): Promise<void> {
  await whileWriting(serverId, async () => {
    const { host, ref } = await filesOf(serverId);
    await host.files.upload(ref, filepath, new Uint8Array(await file.arrayBuffer()), { userId });
  });
}

/** The same for a file that arrives as a stream: it is never held whole. */
export async function uploadFileStream(
  serverId: string,
  filepath: string,
  stream: ReadableStream<Uint8Array>,
  userId: string,
): Promise<void> {
  await whileWriting(serverId, async () => {
    const { host, ref } = await filesOf(serverId);
    await host.files.uploadStream(ref, filepath, stream, { userId });
  });
}

export async function moveFile(
  serverId: string,
  fromPath: string,
  toPath: string,
): Promise<void> {
  await whileWriting(serverId, async () => {
    const { host, ref } = await filesOf(serverId);
    await host.files.move(ref, fromPath, toPath);
  });
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

// On a node, a user has at most two downloads open at once, and so has a
// server (transfer.ts): a download names its user.

/**
 * Whether a download of the server's files may start now, for this user:
 * throws why not. Asks the node nothing and reserves nothing; on this
 * machine a download always may.
 */
export async function checkDownload(serverId: string, userId: string): Promise<void> {
  await connectDB();
  const server = await ServerModel.findById(serverId);
  if (!server) throw new Error("Server not found");
  if (!server.host) return;
  if (!isOnline(server.host)) throw new HostError("HOST_UNREACHABLE", NODE_UNREACHABLE_MESSAGE);
  assertTransferRoom(server.host, { kind: "user-download", userId, serverId: serverRef(server).id });
}

export async function downloadFile(
  serverId: string,
  filepath: string,
  userId?: string,
): Promise<{ stream: ReadableStream<Uint8Array>; filename: string; size: number }> {
  const { host, ref } = await filesOf(serverId);
  return host.files.download(ref, filepath, { userId });
}

export async function downloadFolderAsZip(
  serverId: string,
  folderPath: string,
  userId?: string,
): Promise<{ stream: ReadableStream<Uint8Array>; filename: string }> {
  const { host, ref } = await filesOf(serverId);
  return host.files.downloadZip(ref, folderPath, { userId });
}
