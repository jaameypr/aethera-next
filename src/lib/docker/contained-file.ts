import "server-only";

import path from "node:path";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";

/**
 * Files in a server's folder, opened without ever leaving that folder.
 *
 * What is in a server's folder is written by the game and by its mods and
 * plugins: code the panel does not control, and which runs with fewer rights
 * than the panel has. Any name in there may be a link to somewhere else on
 * the host. Followed, such a link would have the panel show a file of the
 * host to someone who may only see the server, or write over it.
 *
 * So a path is used only if every part of it is what it looks like: real
 * folders down to a plain file. The file is then opened without following a
 * link, and checked to be the one that was looked at, in case its name was
 * pointed elsewhere in between.
 */

/** The path is a link, leads through one, or does not end at a plain file. */
export class NotAPlainFileError extends Error {
  constructor() {
    super("Not a plain file in the server's folder");
    this.name = "NotAPlainFileError";
  }
}

// Unknown to Windows, where the panel only runs for development.
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function isMissing(err: unknown): boolean {
  const code = codeOf(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The server's folder as it really is, or null if it does not exist. The
 * folder itself is the panel's: only what is in it is not trusted.
 */
async function realRoot(root: string): Promise<string | null> {
  try {
    return await realpath(root);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Whether `segments` lead to a folder in `root` with no link on the way. */
export async function isRealFolderInside(
  root: string,
  segments: readonly string[],
): Promise<boolean> {
  const base = await realRoot(root);
  if (!base) return false;

  const folder = path.join(base, ...segments);
  try {
    // With a link on the way, the real path is another one.
    return (await lstat(folder)).isDirectory() && (await realpath(folder)) === folder;
  } catch {
    return false;
  }
}

export interface OpenedFile {
  handle: FileHandle;
  size: number;
}

/**
 * Opens the file `segments` lead to in `root`. Null if there is no such
 * file; nothing is created. The caller closes the handle.
 *
 * @throws NotAPlainFileError for a link, a path through a link, or anything
 *   that is not a plain file
 */
export async function openInside(
  root: string,
  segments: readonly string[],
  access: "read" | "write",
): Promise<OpenedFile | null> {
  const base = await realRoot(root);
  if (!base) return null;
  const file = path.join(base, ...segments);

  let seen;
  try {
    seen = await lstat(file, { bigint: true });
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  // A link, a folder, a device, a pipe.
  if (!seen.isFile()) throw new NotAPlainFileError();
  // With a link among the folders on the way, the real path is another one.
  if ((await realpath(file)) !== file) throw new NotAPlainFileError();

  let handle: FileHandle;
  try {
    // Not truncated here: it is not known yet to be the file that was checked.
    handle = await open(
      file,
      (access === "read" ? constants.O_RDONLY : constants.O_WRONLY) | NOFOLLOW,
    );
  } catch (err) {
    if (isMissing(err)) return null;
    // A link took the file's place since it was looked at.
    if (codeOf(err) === "ELOOP") throw new NotAPlainFileError();
    throw err;
  }

  try {
    const opened = await handle.stat({ bigint: true });
    // Windows names no device for a path (0), only for an open file.
    const sameDevice = seen.dev === BigInt(0) || opened.dev === seen.dev;
    if (!opened.isFile() || opened.ino !== seen.ino || !sameDevice) {
      throw new NotAPlainFileError();
    }
    return { handle, size: Number(opened.size) };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** Replaces all of a file that was opened for writing. */
export async function replaceText(handle: FileHandle, text: string): Promise<void> {
  await handle.truncate(0);
  await handle.writeFile(text, "utf-8");
}

/** The text of the file, or null if there is no such file. */
export async function readTextInside(
  root: string,
  segments: readonly string[],
): Promise<string | null> {
  const opened = await openInside(root, segments, "read");
  if (!opened) return null;
  try {
    return await opened.handle.readFile("utf-8");
  } finally {
    await opened.handle.close();
  }
}

/** Writes the text into the file that is there. False if there is none. */
export async function writeTextInside(
  root: string,
  segments: readonly string[],
  text: string,
): Promise<boolean> {
  const opened = await openInside(root, segments, "write");
  if (!opened) return false;
  try {
    await replaceText(opened.handle, text);
    return true;
  } finally {
    await opened.handle.close();
  }
}

/**
 * Creates the file `name` directly in `root`, owned by `owner` where the
 * panel may decide that. Fails if anything has that name already, a link
 * that points to nothing included: no file is created where a link leads.
 */
export async function createFileInside(
  root: string,
  name: string,
  text: string,
  owner?: { uid: number; gid: number },
): Promise<void> {
  const base = await realpath(root);
  const handle = await open(
    path.join(base, name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
  );
  try {
    await handle.writeFile(text, "utf-8");
    // Through the open file, never through its name.
    if (owner) await handle.chown(owner.uid, owner.gid).catch(() => {});
  } finally {
    await handle.close();
  }
}
