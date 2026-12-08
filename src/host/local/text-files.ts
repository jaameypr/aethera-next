import { mkdir } from "node:fs/promises";
import {
  NotAPlainFileError,
  createFileInside,
  listDetailedInside,
  listInside,
  openInside,
  readTextAtMost,
  replaceText,
  type OpenedFile,
} from "./contained-file";
import { TEXT_FILE_MAX_BYTES } from "../limits";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { refuseNewServerFolder } from "./new-folder-guard";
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
    return deps.storage.resolveServerDataPath(
      server.projectKey,
      server.identifier,
      olderFolderCheck(deps, server),
    );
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

    const isCandidate = (entry: { name: string; kind: string }) =>
      entry.kind === "file" &&
      isVisibleName(entry.name) &&
      !(top && query.skipTopLevel) &&
      extensions.has(extensionOf(entry.name));

    let names;
    try {
      // A folder on the way may be a link to anywhere on the host: then
      // there is nothing to list.
      names = await listInside(root, segments);
    } catch {
      return [];
    }
    if (!names) return [];

    // Only the files that could be wanted are looked at closely, and no more
    // of them than the budget has left.
    let budget = state.left;
    let sized;
    try {
      sized = await listDetailedInside(root, segments, (entry) => isCandidate(entry) && budget-- > 0);
    } catch {
      sized = null;
    }
    const sizes = new Map((sized ?? []).map((entry) => [entry.name, entry]));

    const found: FoundTextFile[] = [];
    for (const named of names) {
      if (state.left <= 0) break;
      if (named.kind === "link" || !isVisibleName(named.name)) continue;
      const entry = named.kind === "file" ? sizes.get(named.name) : { ...named, size: 0 };
      if (!entry) continue;

      const child = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.kind === "folder") {
        if (depth > 0) {
          found.push(...(await filesIn(root, child, depth - 1, query, extensions, state, false)));
        }
      } else if (isCandidate(entry)) {
        state.left -= 1;
        state.counted += 1;
        if (entry.size <= query.maxBytes) found.push({ path: child, size: entry.size });
      }
    }
    return found;
  }

  return {
    async read(server, filePath, options): Promise<TextFileRead> {
      const opened = await open(server, filePath, "read");
      if (opened === "missing" || opened === "not-plain") return { status: opened };

      try {
        // Without a limit of the caller's: what the editor takes.
        const content = await readTextAtMost(
          opened.handle,
          opened.size,
          options?.maxBytes ?? TEXT_FILE_MAX_BYTES,
        );
        if (content === null) return { status: "too-large" };
        return { status: "ok", content };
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
      // The first file of a server that has no folder makes it: not while its
      // files may be elsewhere here (a start writes server.properties first).
      await refuseNewServerFolder(deps, server);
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
