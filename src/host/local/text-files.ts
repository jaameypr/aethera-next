import path from "node:path";
import { lstat, mkdir, readdir } from "node:fs/promises";
import {
  NotAPlainFileError,
  createFileInside,
  isRealFolderInside,
  openInside,
  replaceText,
  type OpenedFile,
} from "./contained-file";
import type { LocalHostDeps } from "./deps";
import { HostError } from "../errors";
import { assertPlainName, assertServerRef, isVisibleName } from "../paths";
import type {
  FoundTextFile,
  HostTextFiles,
  ServerRef,
  TextFileQuery,
  TextFileRead,
  TextFileWrite,
} from "../types";

/**
 * The text files of a server that the panel reads and writes itself:
 * server.properties and the configuration files of mods and plugins.
 *
 * The game and its mods and plugins write these folders. Any name in there
 * may be a link to somewhere else on the host, so nothing here follows one:
 * a linked folder is not listed, and a file that is a link, or lies behind
 * one, is reported as not plain instead of being opened (see contained-file).
 */

function segmentsOf(filePath: unknown): string[] {
  if (typeof filePath !== "string" || filePath === "") {
    throw new HostError("INVALID_NAME", "Not a file of the server");
  }
  const segments = filePath.split("/");
  for (const segment of segments) assertPlainName(segment, "File name");
  return segments;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function createLocalTextFiles(deps: LocalHostDeps): HostTextFiles {
  function serverDir(server: ServerRef): Promise<string> {
    assertServerRef(server);
    return deps.storage.resolveServerDataPath(server.projectKey, server.identifier);
  }

  async function open(
    server: ServerRef,
    filePath: string,
    access: "read" | "write",
  ): Promise<OpenedFile | "missing" | "not-plain"> {
    const segments = segmentsOf(filePath);
    const root = await serverDir(server);
    try {
      return (await openInside(root, segments, access)) ?? "missing";
    } catch (err) {
      // A link may point anywhere on the host: it is not followed.
      if (err instanceof NotAPlainFileError) return "not-plain";
      throw err;
    }
  }

  /** The matching files in `folder` and up to `depth` levels below it. */
  async function filesIn(
    root: string,
    folder: string,
    depth: number,
    query: TextFileQuery,
    extensions: ReadonlySet<string>,
    state: { left: number; counted: number },
    top: boolean,
  ): Promise<FoundTextFile[]> {
    const segments = folder ? folder.split("/") : [];
    // A folder on the way may be a link to anywhere on the host.
    if (!(await isRealFolderInside(root, segments))) return [];

    let entries;
    try {
      entries = await readdir(path.join(root, ...segments), { withFileTypes: true });
    } catch {
      return [];
    }

    const found: FoundTextFile[] = [];
    for (const entry of entries) {
      if (state.left <= 0) break;
      if (entry.isSymbolicLink() || !isVisibleName(entry.name)) continue;

      const child = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth > 0) {
          found.push(...(await filesIn(root, child, depth - 1, query, extensions, state, false)));
        }
      } else if (
        entry.isFile() &&
        !(top && query.skipTopLevel) &&
        extensions.has(extensionOf(entry.name))
      ) {
        state.left -= 1;
        state.counted += 1;
        try {
          const { size } = await lstat(path.join(root, ...child.split("/")));
          if (size <= query.maxBytes) found.push({ path: child, size });
        } catch {
          // gone in the meantime
        }
      }
    }
    return found;
  }

  return {
    async read(server, filePath, options): Promise<TextFileRead> {
      const opened = await open(server, filePath, "read");
      if (opened === "missing" || opened === "not-plain") return { status: opened };

      try {
        if (options?.maxBytes !== undefined && opened.size > options.maxBytes) {
          return { status: "too-large" };
        }
        return { status: "ok", content: await opened.handle.readFile("utf-8") };
      } finally {
        await opened.handle.close();
      }
    },

    async write(server, filePath, text, options): Promise<TextFileWrite> {
      const opened = await open(server, filePath, "write");
      if (opened === "missing" || opened === "not-plain") return { status: opened };

      try {
        if (options?.maxBytes !== undefined && opened.size > options.maxBytes) {
          return { status: "too-large" };
        }
        await replaceText(opened.handle, text);
        return { status: "ok" };
      } finally {
        await opened.handle.close();
      }
    },

    async create(server, name, text, owner) {
      assertPlainName(name, "File name");
      const root = await serverDir(server);
      await mkdir(root, { recursive: true });
      await createFileInside(root, name, text, owner);
    },

    async find(server, query) {
      const root = await serverDir(server);
      if (query.folder !== "") segmentsOf(query.folder);

      const state = { left: query.limit, counted: 0 };
      const files = await filesIn(
        root,
        query.folder,
        query.depth,
        query,
        new Set(query.extensions),
        state,
        true,
      );
      return { files, counted: state.counted };
    },
  };
}
