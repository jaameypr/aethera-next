import { randomBytes } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { holdFolderInside, NotAPlainFileError, readTextAtMost } from "./contained-file";
import { HostError } from "../errors";
import { ASIDE_PREFIX, isPlainName, MOVE_ID, MOVE_MARKER, MOVE_MARKER_MAX_BYTES } from "../paths";
import { NOT_THE_MOVES_FOLDER, WHY_NOT_THE_MOVES_FOLDER } from "../rules/move-mark";
import type { ServerRef } from "../types";

/**
 * The mark of a move in a server's folder (paths.ts, MOVE_MARKER): which
 * move the folder is on its way in, and whose folder it is.
 *
 * A move's cleanups name a folder by its name in the data directory, and may
 * run long after the move, when that name may be another server's (project
 * "a"'s server "b-c" and project "a-b"'s server "c" share "a-b-c"). So a host
 * sets aside or takes out only a folder that carries the move's own mark, and
 * a start never makes an empty folder for a server whose files a move set
 * aside here.
 *
 * The mark is written by the host, but it lies in a server's folder, where
 * the game writes too: it is read as untrusted, never through a link, a plain
 * file only, and no more than MOVE_MARKER_MAX_BYTES of it. What it says is
 * believed only as far as the host can check it: the move's id against the
 * move that asks, the server it names against the folder's name (or the
 * server the panel names), and in a folder set aside against the move's id
 * in that folder's name.
 */

export interface MoveMarker {
  /** The move's id: 24 hex characters. */
  move: string;
  project: string;
  identifier: string;
}

const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const NOCTTY = fsConstants.O_NOCTTY ?? 0;
/** A mark can be read by anyone who may see the folder; only the host writes it. */
const MARK_MODE = 0o644;

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function isMissing(err: unknown): boolean {
  const code = codeOf(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

async function lstatOrNull(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Whether this process may hand what it writes to another user. */
function runsAsRoot(): boolean {
  return process.getuid?.() === 0;
}

/** The text of a mark, exactly: the move, the project and the identifier, in this order. */
export function markText(marker: MoveMarker): string {
  return JSON.stringify({ move: marker.move, project: marker.project, identifier: marker.identifier });
}

/** A mark as it was read, if it is one: exactly the three names, each what it must be. */
function parseMarker(text: string): MoveMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 3 || !keys.every((key) => key === "move" || key === "project" || key === "identifier")) {
    return null;
  }
  if (typeof o.move !== "string" || !MOVE_ID.test(o.move)) return null;
  if (!isPlainName(o.project) || !isPlainName(o.identifier)) return null;
  return { move: o.move, project: o.project, identifier: o.identifier };
}

/**
 * Writes the mark into the server's folder `dir`, in one step: into a new
 * file of its own in the same folder (never one that is there, never through
 * a link), which then takes the mark's name, in place of a mark that is
 * there. Mode 0644; run as root, it belongs to whoever the folder belongs to.
 *
 * NOT_FOUND when there is no such folder (none is made). REFUSED when the
 * folder is not a folder, or something that is not a plain file has the
 * mark's name (a link, a folder): it is left as it is.
 */
export async function writeMoveMarker(dir: string, marker: MoveMarker): Promise<void> {
  const folder = await lstatOrNull(dir);
  if (!folder) throw new HostError("NOT_FOUND", "The server's folder is not there");
  if (!folder.isDirectory()) throw new HostError("REFUSED", "The server's folder is not a folder");

  const file = path.join(dir, MOVE_MARKER);
  const notPlain = () =>
    new HostError("REFUSED", "Something that is not a plain file has the name of a move's mark in the server's folder");
  const before = await lstatOrNull(file);
  if (before && !before.isFile()) throw notPlain();

  const temp = path.join(dir, `${MOVE_MARKER}.${randomBytes(6).toString("hex")}.tmp`);
  // Only a file that is not there: never one a link points to.
  const handle = await open(
    temp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW | NOCTTY,
    MARK_MODE,
  );
  try {
    try {
      await handle.writeFile(markText(marker), "utf-8");
      // Through the open file, never through its name. The owner first: a
      // change of owner may take bits of the mode away.
      if (runsAsRoot()) await handle.chown(folder.uid, folder.gid);
      await handle.chmod(MARK_MODE);
      await handle.datasync().catch(() => {});
    } finally {
      await handle.close();
    }
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }

  try {
    // Takes the name as it is now: a mark is replaced; a link put there
    // meanwhile is replaced as the link it is, never written through; a
    // folder put there meanwhile refuses it.
    await rename(temp, file);
  } catch (err) {
    await unlink(temp).catch(() => {});
    const code = codeOf(err);
    // Windows says EPERM where Linux says EISDIR.
    if (code === "EISDIR" || code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM") throw notPlain();
    throw err;
  }
}

/**
 * Takes the mark of move `moveId` out of the server's folder `dir` again,
 * once the move is over: only a plain file that holds exactly that move's
 * mark, naming `server`. Another move's mark, a mark that is not one, and
 * anything else of its name (a link, a folder) are left as they are; a
 * folder without a mark, or no folder at all, is nothing to do.
 */
export async function removeMoveMarker(dir: string, moveId: string, server: ServerRef): Promise<void> {
  const seen = await readMoveMarker(dir);
  if (seen.status !== "ok" || seen.marker.move !== moveId || !namesOwner(seen.marker, { server })) return;
  // A name, never what it may point to: unlink does not follow a link.
  await unlink(path.join(dir, MOVE_MARKER)).catch((err) => {
    if (!isMissing(err)) throw err;
  });
}

/** Why a folder is not a move's, or the mark it carries. */
export type MarkerRead =
  | { status: "ok"; marker: MoveMarker }
  | { status: "no-folder" | "not-a-folder" | "missing" | "not-plain" | "too-large" | "invalid" };

/**
 * The mark in the folder `dir`, read without following a link: neither the
 * folder nor the mark may be one. Anything that is not a mark says why.
 */
export async function readMoveMarker(dir: string): Promise<MarkerRead> {
  const seen = await lstatOrNull(dir);
  if (!seen) return { status: "no-folder" };
  if (!seen.isDirectory()) return { status: "not-a-folder" };

  let folder;
  try {
    folder = await holdFolderInside(dir, []);
  } catch (err) {
    if (err instanceof NotAPlainFileError) return { status: "not-a-folder" };
    throw err;
  }
  if (!folder) return { status: "no-folder" };
  try {
    let opened;
    try {
      opened = await folder.openFile(MOVE_MARKER);
    } catch (err) {
      if (err instanceof NotAPlainFileError) return { status: "not-plain" };
      throw err;
    }
    if (!opened) return { status: "missing" };
    try {
      const text = await readTextAtMost(opened.handle, opened.size, MOVE_MARKER_MAX_BYTES);
      if (text === null) return { status: "too-large" };
      const marker = parseMarker(text);
      return marker ? { status: "ok", marker } : { status: "invalid" };
    } finally {
      await opened.handle.close();
    }
  } finally {
    await folder.close();
  }
}

const WHY_NOT: Record<Exclude<MarkerRead["status"], "ok">, string> = WHY_NOT_THE_MOVES_FOLDER;

/** Whose folder the mark must name: the server itself, or one whose folder has this name. */
export type MarkOwner = { server: ServerRef } | { folder: string };

function namesOwner(marker: MoveMarker, owner: MarkOwner): boolean {
  if ("server" in owner) {
    return marker.project === owner.server.projectKey && marker.identifier === owner.server.identifier;
  }
  // The folder of the server's name, or of its older naming (its identifier alone).
  return `${marker.project}-${marker.identifier}` === owner.folder || marker.identifier === owner.folder;
}

/**
 * Refuses (REFUSED, "The folder is not this move's: …") unless the folder
 * `dir` carries the mark of move `moveId`, naming the server it belongs to
 * (`owner`): the game may have written the mark, but not the move's id and
 * a server of another folder.
 */
export async function assertMovesFolder(dir: string, moveId: string, owner: MarkOwner): Promise<void> {
  const seen = await readMoveMarker(dir);
  if (seen.status !== "ok") throw new HostError("REFUSED", `${NOT_THE_MOVES_FOLDER}${WHY_NOT[seen.status]}`);
  if (seen.marker.move !== moveId) {
    throw new HostError("REFUSED", `${NOT_THE_MOVES_FOLDER}${WHY_NOT_THE_MOVES_FOLDER["other-move"]}`);
  }
  if (!namesOwner(seen.marker, owner)) {
    throw new HostError("REFUSED", `${NOT_THE_MOVES_FOLDER}${WHY_NOT_THE_MOVES_FOLDER["other-server"]}`);
  }
}

/**
 * Whether a move set the files of `server` aside in the data directory
 * `dataDir`: a `.aethera-left-<move id>` there carries the mark of that same
 * move, naming the server (its project and identifier). A mark of another
 * move in it does not count: that one was not checked when the folder was
 * set aside.
 */
export async function setAsideByMove(dataDir: string, server: ServerRef): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(dataDir);
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
  for (const name of names) {
    const moveId = name.slice(ASIDE_PREFIX.length);
    if (!name.startsWith(ASIDE_PREFIX) || !MOVE_ID.test(moveId)) continue;
    const seen = await readMoveMarker(path.join(dataDir, name));
    if (
      seen.status === "ok" &&
      seen.marker.move === moveId &&
      seen.marker.project === server.projectKey &&
      seen.marker.identifier === server.identifier
    ) {
      return true;
    }
  }
  return false;
}
