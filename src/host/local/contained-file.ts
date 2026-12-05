import path from "node:path";
import { constants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rm,
  type FileHandle,
} from "node:fs/promises";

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
 *
 * A link itself is a name like any other: it is listed, renamed and removed
 * as the link it is. It is never read, never written through, and nothing
 * behind it is looked at.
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

// ---------------------------------------------------------------------------
// Looking at what is there
// ---------------------------------------------------------------------------

/** What a name is by itself: a link is a link, wherever it points. */
export type EntryKind = "file" | "folder" | "link" | "other";

function kindOf(entry: {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}): EntryKind {
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "folder";
  if (entry.isFile()) return "file";
  return "other";
}

/** The parts of a path that was resolved inside `root`. */
export function segmentsInside(root: string, resolved: string): string[] {
  return path.relative(root, resolved).split(path.sep).filter(Boolean);
}

export interface SeenEntry {
  /** Where it is on disk. */
  file: string;
  kind: EntryKind;
  /** Of the name itself, not of what a link points to. */
  stats: Stats;
}

/**
 * What `segments` name in `root`, looked at without following it. Null if
 * nothing has that name.
 *
 * @throws NotAPlainFileError if the way there leads through a link
 */
export async function lookInside(
  root: string,
  segments: readonly string[],
): Promise<SeenEntry | null> {
  const base = await realRoot(root);
  if (!base) return null;
  const file = path.join(base, ...segments);

  if (segments.length > 0) {
    const parent = path.dirname(file);
    let real;
    try {
      real = await realpath(parent);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    // With a link among the folders on the way, the real path is another one.
    if (real !== parent) throw new NotAPlainFileError();
  }

  try {
    const stats = await lstat(file);
    return { file, kind: kindOf(stats), stats };
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

export interface ListedEntry {
  name: string;
  /** Where it is on disk. */
  file: string;
  kind: EntryKind;
}

/**
 * The names in the folder `segments` lead to, each with what it is by
 * itself. Null if there is no such folder.
 *
 * @throws NotAPlainFileError if it is not a folder, or the way there leads
 *   through a link
 */
export async function listInside(
  root: string,
  segments: readonly string[],
): Promise<ListedEntry[] | null> {
  const seen = await lookInside(root, segments);
  if (!seen) return null;
  if (seen.kind !== "folder") throw new NotAPlainFileError();

  const entries = await readdir(seen.file, { withFileTypes: true });
  // It was read through its name: make sure the name still is that folder.
  if ((await realpath(seen.file)) !== seen.file) throw new NotAPlainFileError();

  return entries.map((entry) => ({
    name: entry.name,
    file: path.join(seen.file, entry.name),
    kind: kindOf(entry),
  }));
}

export interface WalkedEntry {
  segments: string[];
  kind: "file" | "folder";
}

/**
 * Every plain file and real folder below the folder `segments` lead to,
 * a folder before what is in it. Links are left out, and nothing behind one
 * is looked at. A folder that cannot be read is left out as well.
 */
export async function* walkInside(
  root: string,
  segments: readonly string[],
): AsyncGenerator<WalkedEntry> {
  let entries;
  try {
    entries = await listInside(root, segments);
  } catch {
    return;
  }
  if (!entries) return;

  for (const entry of entries) {
    if (entry.kind !== "file" && entry.kind !== "folder") continue;
    const child = [...segments, entry.name];
    yield { segments: child, kind: entry.kind };
    if (entry.kind === "folder") yield* walkInside(root, child);
  }
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface WriteOptions {
  /**
   * What to do with a link where a folder or the file itself is to be: by
   * default the call is refused. With this, the link is removed (the link,
   * never what it points to) and a real folder or file takes its place.
   */
  replaceLinks?: boolean;
}

async function lstatOrNull(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * Makes sure `segments` name a folder in `root`, creating what is missing,
 * and returns where it is. No link on the way is followed.
 *
 * @throws NotAPlainFileError for a link on the way (unless it is replaced),
 *   or anything else that is not a folder
 */
export async function ensureFolderInside(
  root: string,
  segments: readonly string[],
  options: WriteOptions = {},
): Promise<string> {
  // The server's folder itself is the panel's to create.
  await mkdir(root, { recursive: true });
  let current = await realpath(root);

  for (const segment of segments) {
    current = path.join(current, segment);

    for (let attempt = 0; ; attempt++) {
      const seen = await lstatOrNull(current);
      if (seen?.isDirectory()) break;
      if (seen?.isSymbolicLink() && options.replaceLinks && attempt < 3) {
        // Not recursive: this removes the link and nothing else.
        await rm(current, { force: true });
        continue;
      }
      if (seen) throw new NotAPlainFileError();

      try {
        await mkdir(current);
        break;
      } catch (err) {
        // Something took the name in between: look at it again.
        if (codeOf(err) !== "EEXIST" || attempt >= 3) throw err;
      }
    }
  }

  // A folder on the way was pointed elsewhere while this was going on.
  if ((await realpath(current)) !== current) throw new NotAPlainFileError();
  return current;
}

/** The open file is the plain file that has this name, where the name looks to be. */
async function assertOpenedIs(handle: FileHandle, file: string): Promise<void> {
  const opened = await handle.stat({ bigint: true });
  const named = await lstat(file, { bigint: true });
  // Windows names no device for a path (0), only for an open file.
  const sameDevice = named.dev === BigInt(0) || opened.dev === named.dev;
  if (
    !opened.isFile() ||
    !named.isFile() ||
    opened.ino !== named.ino ||
    !sameDevice ||
    (await realpath(file)) !== file
  ) {
    throw new NotAPlainFileError();
  }
}

/**
 * Opens the file `segments` name in `root` to write all of it anew. The file
 * and the folders on the way are created if they are missing; what the file
 * held is gone. The caller closes the handle.
 *
 * No link is written through, neither in place of the file nor on the way.
 *
 * @throws NotAPlainFileError for a link (unless it is replaced), a folder,
 *   or anything else that is not a plain file
 */
export async function openForReplaceInside(
  root: string,
  segments: readonly string[],
  options: WriteOptions = {},
): Promise<FileHandle> {
  if (segments.length === 0) throw new NotAPlainFileError();
  const folder = await ensureFolderInside(root, segments.slice(0, -1), options);
  const file = path.join(folder, segments[segments.length - 1]);

  for (let attempt = 0; attempt < 4; attempt++) {
    let seen = await lstatOrNull(file);

    if (seen?.isSymbolicLink()) {
      if (!options.replaceLinks) throw new NotAPlainFileError();
      // Not recursive: this removes the link and nothing else.
      await rm(file, { force: true });
      seen = null;
    }

    if (!seen) {
      let handle: FileHandle;
      try {
        // Only if nothing has the name, and never where a link leads.
        handle = await open(
          file,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        );
      } catch (err) {
        // Something took the name in between: look at it again.
        if (codeOf(err) === "EEXIST") continue;
        throw err;
      }
      try {
        await assertOpenedIs(handle, file);
        return handle;
      } catch (err) {
        await handle.close();
        throw err;
      }
    }

    // Checked to be a plain file inside the folder before anything is cut off.
    const opened = await openInside(root, segments, "write");
    if (!opened) continue;
    try {
      await opened.handle.truncate(0);
      return opened.handle;
    } catch (err) {
      await opened.handle.close();
      throw err;
    }
  }

  throw new NotAPlainFileError();
}
