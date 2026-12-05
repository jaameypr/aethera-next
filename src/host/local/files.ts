import {
  readdir,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
  rm,
  stat,
  mkdir,
  rename as fsRename,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import path from "node:path";
import archiver from "archiver";
import type { LocalHostDeps } from "./deps";
import { assertServerRef, resolveInside } from "../paths";
import type { FileNode, HostFiles, ServerRef } from "../types";

/**
 * The file manager's view of a server's folder.
 *
 * Every path is given relative to the server's folder and resolved here.
 * Entries whose name starts with a dot are not listed. Unlike the text files
 * of the configuration tab (see text-files), a link inside the folder is
 * followed: the file manager shows the folder as the game sees it.
 */

const MAX_DEPTH = 5;

async function buildTree(dir: string, baseDir: string, depth: number): Promise<FileNode[]> {
  if (depth > MAX_DEPTH) return [];

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes: FileNode[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;

    const fullPath = path.join(dir, entry.name);
    try {
      const s = await stat(fullPath);
      const node: FileNode = {
        name: entry.name,
        path: path.relative(baseDir, fullPath),
        isDirectory: entry.isDirectory(),
        size: s.size,
        modifiedAt: s.mtime.getTime(),
      };

      if (entry.isDirectory()) {
        node.children = await buildTree(fullPath, baseDir, depth + 1);
      }

      nodes.push(node);
    } catch {
      // entry may have been removed
    }
  }

  return nodes.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** A Node stream as the web stream a response body is made of. */
export function nodeStreamToWeb(nodeStream: Readable): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: Buffer | string) =>
        controller.enqueue(new Uint8Array(typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
      );
      nodeStream.on("end", () => controller.close());
      nodeStream.on("error", (err) => controller.error(err));
    },
    cancel() {
      nodeStream.destroy();
    },
  });
}

export function createLocalFiles(deps: LocalHostDeps): HostFiles {
  function serverDir(server: ServerRef): Promise<string> {
    assertServerRef(server);
    return deps.storage.resolveServerDataPath(server.projectKey, server.identifier);
  }

  /** Where a path of the server is on disk. Refuses one that leaves its folder. */
  async function locate(server: ServerRef, relative: string): Promise<string> {
    return resolveInside(await serverDir(server), relative);
  }

  return {
    async tree(server) {
      const dir = await serverDir(server);
      return buildTree(dir, dir, 0);
    },

    async read(server, filePath) {
      const resolved = await locate(server, filePath);

      const s = await stat(resolved);
      if (s.isDirectory()) throw new Error("Cannot read a directory");

      const content = await fsReadFile(resolved, "utf-8");
      return { content, size: s.size };
    },

    async write(server, filePath, content) {
      const resolved = await locate(server, filePath);

      await mkdir(path.dirname(resolved), { recursive: true });
      await fsWriteFile(resolved, content, "utf-8");
    },

    async remove(server, filePath) {
      const resolved = await locate(server, filePath);
      await rm(resolved, { recursive: true, force: true });
    },

    async upload(server, filePath, data) {
      const resolved = await locate(server, filePath);

      await mkdir(path.dirname(resolved), { recursive: true });
      await fsWriteFile(resolved, data);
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

      await mkdir(path.dirname(to), { recursive: true });
      await fsRename(from, to);
    },

    async download(server, filePath) {
      const resolved = await locate(server, filePath);
      const s = await stat(resolved);
      if (s.isDirectory()) {
        throw new Error("Path is a directory – use downloadFolderAsZip instead");
      }

      return {
        stream: nodeStreamToWeb(createReadStream(resolved)),
        filename: path.basename(resolved),
        size: s.size,
      };
    },

    async downloadZip(server, folderPath) {
      const resolved = await locate(server, folderPath);
      const s = await stat(resolved);
      if (!s.isDirectory()) throw new Error("Path is not a directory");

      const archive = archiver("zip", { zlib: { level: 6 } });
      archive.directory(resolved, false);
      archive.finalize();

      return {
        stream: nodeStreamToWeb(archive),
        filename: path.basename(resolved) + ".zip",
      };
    },
  };
}
