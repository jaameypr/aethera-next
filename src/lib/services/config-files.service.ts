import "server-only";

import path from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { resolveServerDataPath } from "@/lib/docker/storage";
import {
  NotAPlainFileError,
  isRealFolderInside,
  openInside,
  readTextInside,
  replaceText,
  type OpenedFile,
} from "@/lib/docker/contained-file";
import { parseProperties } from "@/lib/minecraft/properties-file";
import { badRequest, notFound } from "@/lib/api/errors";

/**
 * The configuration files of the server software, its mods and its plugins,
 * as the Configuration tab lists and edits them.
 *
 * They are found by where they are and what they are called, not understood:
 * every mod has its own format and its own keys. So they are shown as text,
 * and a save writes the text as given, comments and layout included.
 *
 *   bukkit.yml, spigot.yml, ...     the server software, in the server's folder
 *   config/...                      mods (Forge, NeoForge, Fabric, Quilt), Paper
 *   <world>/serverconfig/...        mods' settings that belong to one world
 *   plugins/<Plugin>/...            plugins
 *
 * Only such files can be read or written through here, and none is created:
 * this is not the Files tab, and comes with the permission to change the
 * server's settings, not with the one to manage its files.
 *
 * Mods and plugins write these folders. A link in them is never followed: a
 * linked folder is not listed, and a file that is a link, or lies behind
 * one, does not exist as far as this service is concerned (see
 * contained-file).
 */

const EXTENSIONS = new Set(["toml", "json", "json5", "yml", "yaml", "properties", "cfg", "conf", "ini"]);
/** In the server's own folder, where JSON and .properties files are the game's data. */
const ROOT_EXTENSIONS = new Set(["yml", "yaml", "toml"]);

/** Beyond this a file is data, not something to edit in a text field. */
const MAX_BYTES = 512 * 1024;
const MAX_FILES_PER_GROUP = 40;
/** Files looked at in one listing: a plugin may keep a file per player. */
const MAX_FILES_SCANNED = 3000;
/** config/a/b/c/file */
const MAX_CONFIG_SEGMENTS = 5;

/** A file or folder name: not hidden, and nothing a path could be built from. */
const SEGMENT = /^[^.\\/:*?"<>|\u0000-\u001f][^\\/:*?"<>|\u0000-\u001f]*$/;

export interface ConfigFile {
  /** Inside the server's folder, with forward slashes */
  path: string;
  size: number;
}

export interface ConfigFileGroup {
  kind: "server" | "mod" | "plugin";
  /** The mod or plugin; empty for the server's own files */
  name: string;
  files: ConfigFile[];
  /** It has more files than are listed */
  truncated?: true;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Whether a path inside a server's folder is a file this service handles. */
export function isConfigFilePath(filePath: unknown): filePath is string {
  if (typeof filePath !== "string") return false;

  const segments = filePath.split("/");
  if (segments.some((segment) => !SEGMENT.test(segment))) return false;

  const extension = extensionOf(segments[segments.length - 1]);
  if (segments.length === 1) return ROOT_EXTENSIONS.has(extension);
  if (!EXTENSIONS.has(extension)) return false;

  if (segments[0] === "config") return segments.length <= MAX_CONFIG_SEGMENTS;
  if (segments[0] === "plugins") return segments.length === 3 || segments.length === 4;
  return segments.length === 3 && segments[1] === "serverconfig";
}

function isUp(status: IServer["status"]): boolean {
  return status === "running" || status === "starting" || status === "stopping";
}

async function requireServer(serverId: string): Promise<IServer> {
  await connectDB();
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) throw notFound("Server not found");
  return server;
}

// ---------------------------------------------------------------------------
// Finding them
// ---------------------------------------------------------------------------

/** The configuration files in `folder`, and in the folders up to `depth` levels below it. */
async function filesIn(
  root: string,
  folder: string,
  depth: number,
  budget: { left: number },
): Promise<ConfigFile[]> {
  const segments = folder ? folder.split("/") : [];
  // "config" or "plugins" may be a link to anywhere on the host.
  if (!(await isRealFolderInside(root, segments))) return [];

  let entries;
  try {
    entries = await readdir(path.join(root, ...segments), { withFileTypes: true });
  } catch {
    return [];
  }

  const found: ConfigFile[] = [];
  for (const entry of entries) {
    if (budget.left <= 0) break;
    if (entry.isSymbolicLink() || !SEGMENT.test(entry.name)) continue;

    const child = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (depth > 0) found.push(...(await filesIn(root, child, depth - 1, budget)));
    } else if (entry.isFile() && isConfigFilePath(child)) {
      budget.left -= 1;
      try {
        const { size } = await lstat(path.join(root, ...child.split("/")));
        if (size <= MAX_BYTES) found.push({ path: child, size });
      } catch {
        // gone in the meantime
      }
    }
  }
  return found;
}

/** The folder of the world, from server.properties ("world" unless set). */
async function worldFolder(root: string): Promise<string> {
  try {
    const text = await readTextInside(root, ["server.properties"]);
    const name = text && parseProperties(text).find((entry) => entry.key === "level-name")?.value;
    if (name && SEGMENT.test(name)) return name;
  } catch {
    // not a file the panel reads
  }
  return "world";
}

/** What a file belongs to. */
function ownerOf(filePath: string): Pick<ConfigFileGroup, "kind" | "name"> {
  const segments = filePath.split("/");
  if (segments.length === 1) return { kind: "server", name: "" };
  if (segments[0] === "plugins") return { kind: "plugin", name: segments[1] };
  if (segments[0] === "config" && segments.length > 2) return { kind: "mod", name: segments[1] };

  // A loose file: "jei-client.toml" and "jei-server.toml" are both JEI's.
  const file = segments[segments.length - 1];
  const stem = file.slice(0, file.lastIndexOf("."));
  return {
    kind: "mod",
    name: stem.replace(/[-_.](common|client|server|startup)$/i, "") || stem,
  };
}

export async function listConfigFiles(serverId: string): Promise<ConfigFileGroup[]> {
  const server = await requireServer(serverId);
  const root = await resolveServerDataPath(server.projectKey, server.identifier);
  const budget = { left: MAX_FILES_SCANNED };

  const found = [
    ...(await filesIn(root, "", 0, budget)),
    ...(await filesIn(root, "config", MAX_CONFIG_SEGMENTS - 2, budget)),
    ...(await filesIn(root, `${await worldFolder(root)}/serverconfig`, 0, budget)),
    ...(await filesIn(root, "plugins", 2, budget)),
  ];

  const groups = new Map<string, ConfigFileGroup>();
  for (const file of found) {
    const owner = ownerOf(file.path);
    const id = `${owner.kind}:${owner.name.toLowerCase()}`;
    const group = groups.get(id) ?? { ...owner, files: [] };
    group.files.push(file);
    groups.set(id, group);
  }

  const depth = (file: ConfigFile) => file.path.split("/").length;
  for (const group of groups.values()) {
    // A mod's own files before the ones in its folders.
    group.files.sort((a, b) => depth(a) - depth(b) || a.path.localeCompare(b.path));
    if (group.files.length > MAX_FILES_PER_GROUP) {
      group.files.length = MAX_FILES_PER_GROUP;
      group.truncated = true;
    }
  }

  return [...groups.values()].sort(
    (a, b) =>
      Number(b.kind === "server") - Number(a.kind === "server") ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.kind.localeCompare(b.kind),
  );
}

// ---------------------------------------------------------------------------
// Reading and writing one
// ---------------------------------------------------------------------------

/** Opens one of the server's configuration files. The caller closes it. */
async function locate(serverId: string, filePath: unknown, access: "read" | "write") {
  if (!isConfigFilePath(filePath)) throw badRequest("Not a configuration file");

  const server = await requireServer(serverId);
  const root = await resolveServerDataPath(server.projectKey, server.identifier);

  let opened: OpenedFile | null;
  try {
    opened = await openInside(root, filePath.split("/"), access);
  } catch (err) {
    // A link may point anywhere on the host: here it is no file at all.
    if (!(err instanceof NotAPlainFileError)) throw err;
    opened = null;
  }
  if (!opened) throw notFound("File not found");

  if (opened.size > MAX_BYTES) {
    await opened.handle.close();
    throw badRequest("The file is too large to edit here");
  }
  return { server, handle: opened.handle };
}

export async function readConfigFile(
  serverId: string,
  filePath: unknown,
): Promise<{ content: string }> {
  const { handle } = await locate(serverId, filePath, "read");
  try {
    return { content: await handle.readFile("utf-8") };
  } finally {
    await handle.close();
  }
}

export async function writeConfigFile(
  serverId: string,
  filePath: unknown,
  content: unknown,
): Promise<{ restartNeeded: boolean }> {
  if (typeof content !== "string") throw badRequest("The file's text is missing");
  if (Buffer.byteLength(content, "utf-8") > MAX_BYTES) {
    throw badRequest("The text is too large for a configuration file");
  }

  const { server, handle } = await locate(serverId, filePath, "write");
  try {
    await replaceText(handle, content);
  } finally {
    await handle.close();
  }

  // Most mods and plugins read their files once, when the server starts.
  const restartNeeded = isUp(server.status);
  if (restartNeeded) {
    await ServerModel.updateOne({ _id: server._id }, { $inc: { configRevision: 1 } });
  }
  return { restartNeeded };
}
