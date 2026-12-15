import { Readable } from "node:stream";
import path from "node:path";
import archiver from "archiver";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import {
  listDetailedInside,
  lookInside,
  missingError,
  moveInside,
  NotAPlainFileError,
  openInside,
  readTextAtMost,
  removeInside,
  replaceFileInside,
  segmentsInside,
  serverOwner,
  walkInside,
} from "./contained-file";
import { assertServerRef, resolveInside } from "../paths";
import { FILE_TREE_MAX_BYTES, FILE_TREE_MAX_ENTRIES, TEXT_FILE_MAX_BYTES } from "../limits";
import { HostError } from "../errors";
import { SERVER_FOLDER_ITSELF, SERVER_FOLDER_ITSELF_TEXT } from "../rules/server-folder";
import type { FileNode, HostFiles, ServerRef } from "../types";

/**
 * The file manager's view of a server's folder.
 *
 * Every path is given relative to the server's folder and resolved here.
 * Entries whose name starts with a dot are not listed.
 *
 * A link inside the folder is never followed (see contained-file): it is
 * listed as the one name it is, and can be renamed and removed as such. It is
 * not read, not written through, and nothing behind it is reached.
 */

const MAX_DEPTH = 5;

/** As the page lists them: folders first, then by name. */
function sortTree(nodes: FileNode[]): FileNode[] {
  for (const node of nodes) if (node.children) sortTree(node.children);
  return nodes.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * The tree of a folder, five levels below it at most, and no more than the
 * budget: entries, and bytes of the JSON they make. It is read level by
 * level, the levels nearest the top first, and reading stops once the budget
 * is used up: what is further is never read. A folder that was not read
 * whole is marked `truncated` (the top folder itself cannot be).
 */
export async function treeWithin(
  root: string,
  budget: { entries: number; bytes: number },
): Promise<FileNode[]> {
  let entriesLeft = budget.entries;
  // The brackets of the list itself.
  let bytesLeft = budget.bytes - 2;
  const top: FileNode[] = [];
  const queue: { segments: string[]; into: FileNode[]; depth: number; owner: FileNode | null }[] = [
    { segments: [], into: top, depth: 0, owner: null },
  ];

  let i = 0;
  for (; i < queue.length && entriesLeft > 0; i++) {
    const { segments, into, depth, owner } = queue[i];
    let entries;
    try {
      // Each name as what it is by itself: a link is not looked through. One
      // more than the budget leaves, to know whether there are more.
      entries = await listDetailedInside(root, segments, (entry) => !entry.name.startsWith("."), entriesLeft + 1);
    } catch {
      continue;
    }
    if (!entries) continue;

    let cut = entries.length > entriesLeft;
    for (const entry of entries) {
      const child = [...segments, entry.name];
      const isDirectory = entry.kind === "folder";
      const node: FileNode = {
        name: entry.name,
        path: path.join(...child),
        isDirectory,
        size: entry.size,
        modifiedAt: entry.modifiedAt,
      };
      // The entry, a comma, its list of children and its cut mark.
      const cost = Buffer.byteLength(JSON.stringify(node)) + 32;
      if (entriesLeft <= 0 || cost > bytesLeft) {
        entriesLeft = 0;
        cut = true;
        break;
      }
      entriesLeft--;
      bytesLeft -= cost;
      if (isDirectory) {
        node.children = [];
        if (depth < MAX_DEPTH) queue.push({ segments: child, into: node.children, depth: depth + 1, owner: node });
      }
      into.push(node);
    }
    if (cut && owner) owner.truncated = true;
  }
  // The folders the budget did not reach.
  for (; i < queue.length; i++) {
    const owner = queue[i].owner;
    if (owner) owner.truncated = true;
  }

  return sortTree(top);
}

/** What a server's file tree holds at most (tests make it smaller). */
export const fileTreeBudget = { entries: FILE_TREE_MAX_ENTRIES, bytes: FILE_TREE_MAX_BYTES };

/** How far a download is read ahead of the client that takes it. */
const READ_AHEAD_BYTES = 1024 * 1024;

/**
 * A Node stream as the web stream a response body is made of. The source is
 * read only as fast as the client takes it: once READ_AHEAD_BYTES wait in
 * the queue, it is paused until the client asks for more.
 */
export function nodeStreamToWeb(nodeStream: Readable): ReadableStream<Uint8Array> {
  let finished = false;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        nodeStream.on("data", (chunk: Buffer | string) => {
          if (finished) return;
          controller.enqueue(new Uint8Array(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
          if ((controller.desiredSize ?? 0) <= 0) nodeStream.pause();
        });
        nodeStream.on("end", () => {
          if (finished) return;
          finished = true;
          controller.close();
        });
        nodeStream.on("error", (err) => {
          if (finished) return;
          finished = true;
          controller.error(err);
        });
        // Nothing is read before the client asks.
        nodeStream.pause();
      },
      pull() {
        nodeStream.resume();
      },
      cancel() {
        finished = true;
        nodeStream.destroy();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: READ_AHEAD_BYTES }),
  );
}

/**
 * Feeds the plain files and real folders below a folder into a zip, one
 * after the other, so that only one file is open at a time.
 */
async function zipFolder(
  archive: archiver.Archiver,
  root: string,
  folder: readonly string[],
): Promise<void> {
  for await (const entry of walkInside(root, folder)) {
    const name = entry.segments.slice(folder.length).join("/");

    // Each entry keeps the mode and the time it has on disk.
    if (entry.kind === "folder") {
      const seen = await lookInside(root, entry.segments).catch(() => null);
      archive.append("", {
        name: `${name}/`,
        ...(seen ? { mode: seen.stats.mode & 0o7777, date: seen.stats.mtime } : {}),
      });
      continue;
    }

    const opened = await openInside(root, entry.segments, "read").catch(() => null);
    if (!opened) continue;
    const { mtime, mode } = await opened.handle.stat();

    await new Promise<void>((resolve, reject) => {
      const done = () => {
        archive.off("error", failed);
        archive.off("close", gone);
        resolve();
      };
      const failed = (err: Error) => {
        archive.off("entry", done);
        archive.off("close", gone);
        reject(err);
      };
      // The client gave up: the zip is closed, and this waits no longer.
      const gone = () => {
        archive.off("entry", done);
        archive.off("error", failed);
        reject(new Error("The download was ended"));
      };
      archive.once("entry", done);
      archive.once("error", failed);
      archive.once("close", gone);
      archive.append(opened.handle.createReadStream(), { name, date: mtime, mode: mode & 0o7777 });
    });
  }
}

export function createLocalFiles(deps: LocalHostDeps): HostFiles {
  function serverDir(server: ServerRef): Promise<string> {
    assertServerRef(server);
    return deps.storage.resolveServerDataPath(
      server.projectKey,
      server.identifier,
      olderFolderCheck(deps, server),
    );
  }

  /** Where a path of the server is. Refuses one that leaves its folder. */
  async function locate(server: ServerRef, relative: string) {
    const dir = await serverDir(server);
    const resolved = resolveInside(dir, relative);
    return { dir, resolved, segments: segmentsInside(dir, resolved) };
  }

  return {
    async tree(server) {
      const dir = await serverDir(server);
      return treeWithin(dir, fileTreeBudget);
    },

    async read(server, filePath) {
      const { dir, segments } = await locate(server, filePath);

      const seen = await lookInside(dir, segments);
      if (!seen) throw missingError(segments);
      if (seen.kind === "folder") throw new Error("Cannot read a directory");
      // A link, a pipe, a device: not opened at all.
      if (seen.kind !== "file") throw new NotAPlainFileError();

      const opened = await openInside(dir, segments, "read");
      if (!opened) throw missingError(segments);
      try {
        const content = await readTextAtMost(opened.handle, opened.size, TEXT_FILE_MAX_BYTES);
        if (content === null) {
          throw new HostError(
            "TOO_LARGE",
            `The file is larger than ${TEXT_FILE_MAX_BYTES / 1024 / 1024} MB: download it instead`,
          );
        }
        return { content, size: Buffer.byteLength(content, "utf-8") };
      } finally {
        await opened.handle.close();
      }
    },

    async write(server, filePath, content) {
      // Checked before anything is touched.
      if (typeof content !== "string") throw new TypeError("File content must be text");
      if (Buffer.byteLength(content, "utf-8") > TEXT_FILE_MAX_BYTES) {
        throw new RangeError("File content is larger than a text file may be");
      }
      const { dir, segments } = await locate(server, filePath);

      // What it makes is the game's, or the game cannot write there.
      await replaceFileInside(dir, segments, content, { owner: await serverOwner(dir) });
    },

    async remove(server, filePath) {
      const { dir, segments } = await locate(server, filePath);
      // "", "." or "config/.." name the server's folder itself: a remove of
      // it would take the whole server, its world included, with it.
      if (segments.length === 0) {
        throw new HostError("REFUSED", SERVER_FOLDER_ITSELF_TEXT, { reason: SERVER_FOLDER_ITSELF });
      }

      // A link is removed as the link it is, and nothing behind one is
      // removed. Removing what is gone is fine.
      await removeInside(dir, segments);
    },

    async upload(server, filePath, data) {
      const { dir, segments } = await locate(server, filePath);

      await replaceFileInside(dir, segments, data, { owner: await serverOwner(dir) });
    },

    async uploadStream(server, filePath, data) {
      const { dir, segments } = await locate(server, filePath);

      // Also the hand-over of an upload that arrived in pieces.
      await replaceFileInside(
        dir,
        segments,
        Readable.fromWeb(data as unknown as Parameters<typeof Readable.fromWeb>[0]),
        { owner: await serverOwner(dir) },
      );
    },

    async move(server, fromPath, toPath) {
      const dir = await serverDir(server);
      const from = resolveInside(dir, fromPath);
      const to = resolveInside(dir, toPath);

      // Guard against moving into itself or a child of itself
      const fromNorm = path.normalize(from) + path.sep;
      if (path.normalize(to) === path.normalize(from) || path.normalize(to).startsWith(fromNorm)) {
        throw new Error("Cannot move a path into itself or one of its subdirectories");
      }

      // A link is moved as the link it is; nothing is moved through one. The
      // folders made on the way are the game's; what is moved keeps its owner.
      await moveInside(dir, segmentsInside(dir, from), segmentsInside(dir, to), {
        owner: await serverOwner(dir),
      });
    },

    async download(server, filePath) {
      const { dir, resolved, segments } = await locate(server, filePath);

      const seen = await lookInside(dir, segments);
      if (!seen) throw missingError(segments);
      if (seen.kind === "folder") {
        throw new Error("Path is a directory – use downloadFolderAsZip instead");
      }
      // A link, a pipe, a device: not opened at all.
      if (seen.kind !== "file") throw new NotAPlainFileError();

      const opened = await openInside(dir, segments, "read");
      if (!opened) throw missingError(segments);

      return {
        // Read through the file that was checked, not through its name again.
        stream: nodeStreamToWeb(opened.handle.createReadStream()),
        filename: path.basename(resolved),
        size: opened.size,
      };
    },

    async downloadZip(server, folderPath) {
      const { dir, resolved, segments } = await locate(server, folderPath);

      const seen = await lookInside(dir, segments);
      if (!seen) throw missingError(segments);
      if (seen.kind === "link") throw new NotAPlainFileError();
      if (seen.kind !== "folder") throw new Error("Path is not a directory");

      const archive = archiver("zip", { zlib: { level: 6 } });
      zipFolder(archive, dir, segments).then(
        () => archive.finalize(),
        (err) => archive.destroy(err instanceof Error ? err : new Error(String(err))),
      );

      return {
        stream: nodeStreamToWeb(archive),
        filename: path.basename(resolved) + ".zip",
      };
    },
  };
}
