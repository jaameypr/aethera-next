import path from "node:path";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { HostError } from "../errors";
import { constants, existsSync, type BigIntStats, type Stats } from "node:fs";
import {
  chmod,
  chown,
  lchown,
  lstat,
  lutimes,
  mkdir,
  open,
  opendir,
  readdir,
  readlink,
  realpath,
  rename,
  rmdir,
  symlink,
  unlink,
  utimes,
  type FileHandle,
} from "node:fs/promises";

/**
 * Files in a server's folder, reached without ever leaving that folder.
 *
 * What is in a server's folder is written by the game and by its mods and
 * plugins: code the panel does not control, and which runs with fewer rights
 * than the panel has. Any name in there may be a link to somewhere else on
 * the host. Followed, such a link would have the panel show a file of the
 * host to someone who may only see the server, or write over it. And a name
 * that is a folder now may be a link a moment later.
 *
 * So nothing here trusts a path. From the server's folder, which is the
 * panel's own, the way goes down one folder at a time, and each folder is
 * opened without following a link. On Linux everything further is named
 * through the folder that is open (/proc/self/fd): whatever is done to the
 * names on the way afterwards, the open folder stays the one that was
 * reached. Where that is not possible (Windows and macOS, where the panel
 * only runs for development), a path is used only if every part of it is what
 * it looks like, and a file that was opened is checked to be the one that was
 * looked at.
 *
 * A link itself is a name like any other: it is listed, renamed and removed
 * as the link it is. It is never read, never written through, and nothing
 * behind it is looked at.
 */

/** The path is a link, leads through one, or does not end at a plain file. */
export class NotAPlainFileError extends Error {
  /** What it is, for a page that says it in its user's language. */
  readonly reason = "NOT_A_PLAIN_FILE";

  constructor() {
    super("Not a plain file in the server's folder");
    this.name = "NotAPlainFileError";
  }
}

// Unknown to Windows.
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
// A pipe or a terminal that has the name of a file must not hold the panel up.
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const NOCTTY = constants.O_NOCTTY ?? 0;

const PROC_FD = "/proc/self/fd";

export type FileAccessMode = "anchored" | "named" | "refused";

/**
 * How folders are reached: through open handles on Linux; by name, with the
 * checks described above, on Windows and macOS (development only). Linux
 * without /proc/self/fd or the open flags is refused rather than reached by
 * name: there the panel is in production.
 */
export function fileAccessMode(
  platform: string,
  hasProcFd: boolean,
  hasFlags: boolean,
): FileAccessMode {
  if (platform === "linux") return hasProcFd && hasFlags ? "anchored" : "refused";
  return "named";
}

const MODE = fileAccessMode(
  process.platform,
  existsSync(PROC_FD),
  NOFOLLOW !== 0 && DIRECTORY !== 0,
);

/** Whether an open folder can be named through its handle (see above). */
const ANCHORED = MODE === "anchored";

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function isMissing(err: unknown): boolean {
  const code = codeOf(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** What the file system says for a name nothing has, without a path of the host in it. */
/**
 * What the host says for a name nothing has: NOT_FOUND, with the path inside
 * the server's folder and no path of the host.
 */
export function missingError(segments: readonly string[]): HostError {
  return new HostError("NOT_FOUND", `ENOENT: no such file or directory, '${segments.join("/")}'`);
}

/** One part of a path: never a way to somewhere else. */
function plain(name: string): string {
  if (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes(path.sep) ||
    name.includes("\0")
  ) {
    throw new NotAPlainFileError();
  }
  return name;
}

/**
 * Removes the one name `file`: a file, a link (never what it points to), a
 * pipe. Never a folder, and never anything below one: false if the name is a
 * folder by now (look again). Not fs.rm(): it checks and removes in two steps
 * by path, and removes a folder that was swapped in between with all in it.
 */
async function unlinkName(file: string): Promise<boolean> {
  try {
    await unlink(file);
    return true;
  } catch (err) {
    if (isMissing(err)) return true;
    // Linux says EISDIR for a folder; Windows and macOS say EPERM.
    if (codeOf(err) === "EISDIR") return false;
    if (codeOf(err) === "EPERM" && (await lstatOrNull(file))?.isDirectory()) return false;
    throw err;
  }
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

// ---------------------------------------------------------------------------
// A folder that was reached without following a link
// ---------------------------------------------------------------------------

interface Folder {
  /** A path that names this very folder. */
  readonly self: string;
  /** The folder's open handle, where it is named through one. */
  readonly handle?: FileHandle;
  /** A path that names `name` in this very folder. */
  at(name: string): string;
  close(): Promise<void>;
}

/** A folder the walk down to it made, in the folder it is in (held open until the walk's folder is closed). */
interface MadeFolder {
  parent: Folder;
  name: string;
  made: BigIntStats;
}

/**
 * The folder a walk reached (enterFolder). A write that fails removes the
 * folders its walk made (removeMade): it leaves no folder of its own behind.
 */
interface EnteredFolder extends Folder {
  /**
   * Removes the folders the walk made, the deepest first, each while its name
   * still holds the one that was made and it is empty. Never fails. The
   * caller still closes the folder.
   */
  removeMade(): Promise<void>;
}

/** Named through its open handle: no name on the way can lead it elsewhere. */
function anchoredFolder(handle: FileHandle): Folder {
  const self = `${PROC_FD}/${handle.fd}`;
  return {
    self,
    handle,
    at: (name) => `${self}/${plain(name)}`,
    close: () => handle.close(),
  };
}

/** Named by its path, which was checked to hold no link. */
function namedFolder(dir: string): Folder {
  return {
    self: dir,
    at: (name) => path.join(dir, plain(name)),
    close: async () => {},
  };
}

interface EnterOptions {
  /** Create the folders that are missing. */
  create?: boolean;
  /** Remove a link that is in the way (the link, never what it points to). */
  replaceLinks?: boolean;
  /** Who gets each folder that is created (see WriteOptions). */
  owner?: Owner;
}

/** Makes the folder `file`. False if something took the name in between: look at it again. */
async function makeFolder(file: string): Promise<boolean> {
  try {
    await mkdir(file);
    return true;
  } catch (err) {
    if (codeOf(err) !== "EEXIST") throw err;
    return false;
  }
}

/**
 * The codes with which a change of owner is refused rather than failed: the
 * process may not give anything away (root without CAP_CHOWN, a user
 * namespace), the file system squashes root (NFS) or keeps no owners, or it
 * knows no such ids.
 */
const OWNER_REFUSED = new Set(["EPERM", "EINVAL", "ENOSYS", "ENOTSUP"]);

/**
 * Gives what `handle` holds to `owner`. Where that is refused (OWNER_REFUSED)
 * it stays this process's, as it was before the host gave anything away, and
 * the write goes on: as for a file that is replaced. Any other error fails.
 */
async function giveThrough(handle: FileHandle, owner: Owner): Promise<void> {
  try {
    await handle.chown(owner.uid, owner.gid);
  } catch (err) {
    if (!OWNER_REFUSED.has(codeOf(err) ?? "")) throw err;
  }
}

/** Whether what a name holds (`named`) is what was opened (`opened`). Windows names no device for a path (0). */
function isSameEntry(opened: BigIntStats, named: BigIntStats): boolean {
  return opened.ino === named.ino && (named.dev === BigInt(0) || opened.dev === named.dev);
}

/**
 * Gives the folder `name` that was just made in `parent`, open as `folder`,
 * to `owner` (see giveThrough): through its open handle, or by path through a
 * handle checked to be the folder its name holds, with no link on the way.
 * Never through a name that may lead elsewhere. If this fails, the folder is
 * closed and removed again while its name still holds it and it is empty: a
 * write that failed leaves no folder of its own behind, which would stay this
 * process's. The folders the same walk made above it are enterFolder's to
 * remove.
 */
async function giveFolder(parent: Folder, name: string, folder: Folder, owner: Owner): Promise<Folder> {
  // The folder as it was opened to be given away: only that one is removed.
  let opened: BigIntStats | null = null;
  try {
    if (folder.handle) {
      await giveThrough(folder.handle, owner);
      return folder;
    }
    const handle = await open(folder.self, constants.O_RDONLY | DIRECTORY | NOFOLLOW | NOCTTY);
    try {
      const seen = await handle.stat({ bigint: true });
      const named = await lstat(folder.self, { bigint: true });
      if (
        !seen.isDirectory() ||
        !named.isDirectory() ||
        !isSameEntry(seen, named) ||
        (await realpath(folder.self)) !== folder.self
      ) {
        throw new NotAPlainFileError();
      }
      opened = seen;
      await giveThrough(handle, owner);
      return folder;
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (folder.handle) opened = await folder.handle.stat({ bigint: true }).catch(() => null);
    await folder.close().catch(() => {});
    if (opened) await removeMadeFolder(parent, name, opened);
    throw err;
  }
}

/**
 * Removes the folder `name` in `parent` if it is still the one that was made
 * (`made`) and still empty: rmdir removes nothing else, and never follows a
 * link. What was put into it meanwhile is kept, and so is the folder.
 */
async function removeMadeFolder(parent: Folder, name: string, made: BigIntStats): Promise<void> {
  const named = await lstat(parent.at(name), { bigint: true }).catch(() => null);
  if (named?.isDirectory() && isSameEntry(made, named)) await rmdir(parent.at(name)).catch(() => {});
}

/**
 * Gives the file `name` this call just created in the folder, open as
 * `handle`, to `owner` (see giveThrough). If that fails, the file is closed
 * and removed again while its name still holds it: a write that failed
 * leaves no empty file behind.
 */
async function giveNewFile(
  folder: Folder,
  name: string,
  handle: FileHandle,
  owner: Owner | undefined,
): Promise<FileHandle> {
  if (!owner) return handle;
  try {
    await giveThrough(handle, owner);
    return handle;
  } catch (err) {
    const made = await handle.stat({ bigint: true }).catch(() => null);
    await handle.close().catch(() => {});
    const named = await lstat(folder.at(name), { bigint: true }).catch(() => null);
    if (made && named?.isFile() && isSameEntry(made, named)) {
      await unlinkName(folder.at(name)).catch(() => {});
    }
    throw err;
  }
}

/**
 * Decides what to do about a name on the way that is no folder. True: look
 * again. False: there is no way here (and none is to be made).
 *
 * @throws NotAPlainFileError for a link that stays, or a file where a folder
 *   is to be created
 */
async function makeWay(file: string, options: EnterOptions): Promise<boolean> {
  const seen = await lstatOrNull(file);
  if (!seen || seen.isDirectory()) return true;

  if (seen.isSymbolicLink()) {
    if (!options.replaceLinks) throw new NotAPlainFileError();
    // The link and nothing else. If it is a folder by now: look again.
    await unlinkName(file);
    return true;
  }

  // A file, a pipe, a device.
  if (options.create) throw new NotAPlainFileError();
  return false;
}

/** A folder entered, and if this step made it, what was made. */
interface Step {
  folder: Folder;
  made: BigIntStats | null;
}

/** The folder `name` in `parent`, opened without following a link. */
async function enterAnchored(parent: Folder, name: string, options: EnterOptions): Promise<Folder | null> {
  return (await stepAnchored(parent, name, options))?.folder ?? null;
}

/** The same by path, for where a folder cannot be named through its handle. */
async function enterNamed(parent: Folder, name: string, options: EnterOptions): Promise<Folder | null> {
  return (await stepNamed(parent, name, options))?.folder ?? null;
}

/** enterAnchored, saying whether it made the folder. */
async function stepAnchored(
  parent: Folder,
  name: string,
  options: EnterOptions,
): Promise<Step | null> {
  const next = parent.at(name);
  // Whether the folder there was made by this call: only that one gets options.owner.
  let made = false;

  for (let attempt = 0; attempt < 5; attempt++) {
    let handle: FileHandle;
    try {
      handle = await open(next, constants.O_RDONLY | DIRECTORY | NOFOLLOW | NOCTTY);
    } catch (err) {
      const code = codeOf(err);
      if (code === "ENOENT") {
        if (!options.create) return null;
        made = await makeFolder(next);
      } else if (code === "ELOOP" || code === "ENOTDIR") {
        made = false;
        if (!(await makeWay(next, options))) return null;
      } else {
        throw err;
      }
      continue;
    }
    const folder = anchoredFolder(handle);
    if (!made) return { folder, made: null };
    if (options.owner) await giveFolder(parent, name, folder, options.owner);
    try {
      return { folder, made: await handle.stat({ bigint: true }) };
    } catch (err) {
      await folder.close().catch(() => {});
      throw err;
    }
  }
  throw new NotAPlainFileError();
}

/** enterNamed, saying whether it made the folder. */
async function stepNamed(
  parent: Folder,
  name: string,
  options: EnterOptions,
): Promise<Step | null> {
  const next = parent.at(name);
  let made = false;

  for (let attempt = 0; attempt < 5; attempt++) {
    const seen = await lstatOrNull(next);
    if (seen?.isDirectory()) {
      const folder = namedFolder(next);
      if (!made) return { folder, made: null };
      if (options.owner) await giveFolder(parent, name, folder, options.owner);
      return { folder, made: await lstat(next, { bigint: true }) };
    }

    if (seen) {
      made = false;
      if (!(await makeWay(next, options))) return null;
    } else {
      if (!options.create) return null;
      made = await makeFolder(next);
    }
  }
  throw new NotAPlainFileError();
}

/**
 * Goes from `root` down `segments`, one folder at a time, never through a
 * link. Null if a folder on the way is missing and is not to be created. The
 * caller closes what it gets.
 *
 * If the walk fails, every folder it made is removed again (see
 * removeMadeFolder), the deepest first: a folder whose change of owner
 * failed, and the ones made above it on the way. A write that fails after
 * the walk removes them with removeMade.
 *
 * @throws NotAPlainFileError where a link is in the way (unless it is
 *   replaced)
 */
async function enterFolder(
  root: string,
  segments: readonly string[],
  options: EnterOptions = {},
): Promise<EnteredFolder | null> {
  if (MODE === "refused") {
    throw new Error(
      "This Linux system has no /proc/self/fd: the host does not reach a server's files without it",
    );
  }
  // The server's folder itself is the panel's to create.
  if (options.create) await mkdir(root, { recursive: true });
  const base = await realRoot(root);
  if (!base) return null;

  let folder: Folder;
  if (ANCHORED) {
    try {
      // Its real path: should the folder itself be swapped for a link
      // meanwhile, the open fails rather than follow it.
      folder = anchoredFolder(await open(base, constants.O_RDONLY | DIRECTORY | NOFOLLOW | NOCTTY));
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  } else {
    folder = namedFolder(base);
  }

  // The folders this walk made. The folder each is in stays open until the
  // end, so each can be removed again through it.
  const made: MadeFolder[] = [];
  const removeMade = async () => {
    for (const one of [...made].reverse()) await removeMadeFolder(one.parent, one.name, one.made).catch(() => {});
  };
  const closeParents = async () => {
    for (const one of made) await one.parent.close().catch(() => {});
  };

  try {
    for (const segment of segments) {
      const next = ANCHORED
        ? await stepAnchored(folder, segment, options)
        : await stepNamed(folder, segment, options);
      if (next?.made) made.push({ parent: folder, name: segment, made: next.made });
      else await folder.close();
      if (!next) {
        await closeParents();
        return null;
      }
      folder = next.folder;
    }

    // By path, a folder on the way may have been pointed elsewhere while
    // this was going on: then its real path is another one.
    if (!ANCHORED && (await realpath(folder.self)) !== folder.self) {
      throw new NotAPlainFileError();
    }
  } catch (err) {
    await folder.close().catch(() => {});
    await removeMade();
    await closeParents();
    throw err;
  }

  const reached = folder;
  return {
    self: reached.self,
    ...(reached.handle ? { handle: reached.handle } : {}),
    at: (name) => reached.at(name),
    close: async () => {
      await reached.close();
      await closeParents();
    },
    removeMade,
  };
}

/** The folder a path's last part is in, and that last part. */
function split(segments: readonly string[]): { parent: readonly string[]; name: string } {
  if (segments.length === 0) throw new NotAPlainFileError();
  return { parent: segments.slice(0, -1), name: segments[segments.length - 1] };
}

// ---------------------------------------------------------------------------
// Opening files
// ---------------------------------------------------------------------------

export interface OpenedFile {
  handle: FileHandle;
  size: number;
}

/** Opens the plain file `name` in the folder. Null if nothing has that name. */
async function openFileIn(
  folder: Folder,
  name: string,
  access: "read" | "write",
): Promise<OpenedFile | null> {
  const file = folder.at(name);

  for (let attempt = 0; ; attempt++) {
    // Looked at before it is opened: a pipe or a device is not opened at all.
    let seen;
    try {
      seen = await lstat(file, { bigint: true });
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    // A link, a folder, a device, a pipe.
    if (!seen.isFile()) throw new NotAPlainFileError();
    // By path, with a link among the folders on the way, the real path is
    // another one.
    if (!ANCHORED && (await realpath(file)) !== file) throw new NotAPlainFileError();

    let handle: FileHandle;
    try {
      // Not truncated here: it is not known yet to be the file that was
      // looked at.
      handle = await open(
        file,
        (access === "read" ? constants.O_RDONLY : constants.O_WRONLY) |
          NOFOLLOW |
          NONBLOCK |
          NOCTTY,
      );
    } catch (err) {
      if (isMissing(err)) return null;
      // A link took the file's place since it was looked at, or a folder,
      // or a pipe nobody reads.
      const code = codeOf(err);
      if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") {
        throw new NotAPlainFileError();
      }
      throw err;
    }

    try {
      const opened = await handle.stat({ bigint: true });
      // Windows names no device for a path (0), only for an open file.
      const sameDevice = seen.dev === BigInt(0) || opened.dev === seen.dev;
      if (opened.isFile() && opened.ino === seen.ino && sameDevice) {
        return { handle, size: Number(opened.size) };
      }
    } catch (err) {
      await handle.close();
      throw err;
    }
    await handle.close();

    // Not the file that was looked at: its name was given to something else
    // in between. The game replaces its files that way, so look again; but
    // not for ever.
    if (attempt >= 2) throw new NotAPlainFileError();
  }
}

/**
 * Creates the file `name` in the folder. Fails with EEXIST if anything has
 * that name already, a link that points to nothing included: no file is
 * created where a link leads.
 */
async function createFileIn(folder: Folder, name: string): Promise<FileHandle> {
  const file = folder.at(name);
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
  );
  if (ANCHORED) return handle;

  // By path: make sure the file is where its name looks to be.
  try {
    const opened = await handle.stat({ bigint: true });
    const named = await lstat(file, { bigint: true });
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
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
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
  const { parent, name } = split(segments);
  const folder = await enterFolder(root, parent);
  if (!folder) return null;
  try {
    return await openFileIn(folder, name, access);
  } finally {
    await folder.close();
  }
}

/** Replaces all of a file that was opened for writing. */
/**
 * The text of an open file, read from its start, or null when it holds more
 * than `maxBytes`. Never reads more than one byte past the limit, whatever
 * the file grows to meanwhile.
 */
export async function readTextAtMost(
  handle: FileHandle,
  size: number,
  maxBytes: number,
): Promise<string | null> {
  if (size > maxBytes) return null;
  const buffer = Buffer.alloc(Math.min(size, maxBytes) + 1);
  let filled = 0;
  for (;;) {
    if (filled === buffer.length) {
      // As much as it may hold and more: look whether it ends here.
      if (filled > maxBytes) return null;
      break;
    }
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  if (filled > maxBytes) return null;
  return buffer.subarray(0, filled).toString("utf-8");
}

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
  const folder = await enterFolder(root, []);
  if (!folder) throw missingError([]);

  let handle: FileHandle;
  try {
    handle = await createFileIn(folder, name);
  } finally {
    await folder.close();
  }
  try {
    await handle.writeFile(text, "utf-8");
    // Through the open file, never through its name.
    if (owner) await handle.chown(owner.uid, owner.gid).catch(() => {});
  } finally {
    await handle.close();
  }
}

export interface WriteOptions {
  /**
   * What to do with a link where a folder or the file itself is to be: by
   * default the call is refused. With this, the link is removed (the link,
   * never what it points to) and a real folder or file takes its place.
   */
  replaceLinks?: boolean;
  /**
   * Who gets what the call makes: each folder it creates on the way, and the
   * file where it creates one. For a host that runs as root, so that the
   * server's user may write there. Given through the open handle, never
   * through a name. A folder or file that is there keeps its owner, and so
   * does the server's folder itself. Without it, or where the system refuses
   * the change of owner (see giveThrough), what is made is this process's.
   */
  owner?: Owner;
}

/** Whether this process may hand what it makes to another user: only root may. */
export function runsAsRoot(): boolean {
  return process.getuid?.() === 0;
}

/**
 * Who gets what the host makes in the server's folder `dir` (WriteOptions.owner).
 * As root: the folder's own owner, or the game cannot write into a folder or
 * file the host made (a plugin's folder, an uploaded region file). Otherwise
 * nobody else: what this process makes is its own, as before. The folder
 * itself is looked at, never through a link: where it is missing or a link
 * stands in its place there is no owner, and the writer refuses or makes it
 * as before.
 *
 * The owner is read from the server's folder, not fixed, so the tenant can
 * steer it: the image's start gives /data to the UID and GID in the server's
 * env (the panel sets those to 1000 over the user's own, but nothing here
 * relies on that). That is acceptable: the host never gives away more than
 * the game already writes as. It gives only what it makes for the tenant,
 * inside that server's own folder and with the modes it always had, to the
 * user the game runs as. Nothing may trust this value or use it outside a
 * server's folder.
 */
export async function serverOwner(dir: string): Promise<Owner | undefined> {
  if (!runsAsRoot()) return undefined;
  const folder = await lstatOrNull(dir).catch(() => null);
  return folder?.isDirectory() ? { uid: folder.uid, gid: folder.gid } : undefined;
}

/**
 * Makes sure `segments` name a folder in `root`, creating what is missing.
 * No link on the way is followed.
 *
 * @throws NotAPlainFileError for a link on the way (unless it is replaced),
 *   or anything else that is not a folder
 */
export async function ensureFolderInside(
  root: string,
  segments: readonly string[],
  options: WriteOptions = {},
): Promise<void> {
  const folder = await enterFolder(root, segments, { create: true, ...options });
  await folder?.close();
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
  const { parent, name } = split(segments);
  const folder = await enterFolder(root, parent, { create: true, ...options });
  if (!folder) throw missingError(parent);

  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      let created: FileHandle | null = null;
      try {
        // Only if nothing has the name, and never where a link leads.
        created = await createFileIn(folder, name);
      } catch (err) {
        if (codeOf(err) !== "EEXIST") throw err;
      }
      if (created) return await giveNewFile(folder, name, created, options.owner);

      // Something has the name.
      const seen = await lstatOrNull(folder.at(name));
      if (!seen) continue;
      if (seen.isSymbolicLink()) {
        if (!options.replaceLinks) throw new NotAPlainFileError();
        // The link and nothing else. If it is a folder by now, the next
        // look says so.
        await unlinkName(folder.at(name));
        continue;
      }

      // Known to be a plain file inside the folder before anything is cut off.
      const opened = await openFileIn(folder, name, "write");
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
  } catch (err) {
    await folder.removeMade();
    throw err;
  } finally {
    await folder.close();
  }
}

/** The name of the new file replaceFileInside writes into before it takes the name of the one it replaces. */
const newTempName = () => `.aethera-${randomBytes(6).toString("hex")}.tmp`;
const TEMP_NAME = /^\.aethera-[0-9a-f]{12}\.tmp$/;
/** Nothing writes into one of them this long without a pause: the write was killed. */
const TEMP_LEFT_MS = 6 * 60 * 60_000;
/** So many of them are removed by one write, which is not held up by more. */
const TEMPS_AT_ONCE = 100;

/**
 * Removes the files of that name which nothing has written to for hours, in
 * this very folder: a write whose process was killed leaves its own there,
 * which nothing else ever removes. Only plain files (a link of that name, and
 * what is behind it, stays), and only that one name each. Never fails: the
 * write it comes before does not depend on it.
 */
async function removeLeftTemps(folder: Folder): Promise<void> {
  try {
    const left = await namesIn(folder, (entry) => entry.kind === "file" && TEMP_NAME.test(entry.name), TEMPS_AT_ONCE);
    for (const { name } of left) {
      const seen = await lstatOrNull(folder.at(name));
      if (seen?.isFile() && Date.now() - seen.mtimeMs > TEMP_LEFT_MS) await unlinkName(folder.at(name));
    }
  } catch (err) {
    console.warn("[files] What killed writes left could not be removed:", codeOf(err) ?? "unknown");
  }
}

/**
 * Writes `data` as the file `segments` name in `root`, in one step: it goes
 * into a new file in the same folder, which then takes the name. A write that
 * fails leaves the file as it was, never cut short. A file that is replaced
 * keeps its mode and owner. The folders on the way are created.
 *
 * Nothing is written through a link: a link in the file's place is refused
 * (or replaced, with replaceLinks), and so is a folder or anything that is
 * not a plain file.
 */
export async function replaceFileInside(
  root: string,
  segments: readonly string[],
  data: string | Uint8Array | Readable,
  options: WriteOptions = {},
): Promise<void> {
  if (typeof data !== "string" && !(data instanceof Uint8Array) && !(data instanceof Readable)) {
    throw new TypeError("What is written must be text, bytes or a stream");
  }
  const { parent, name } = split(segments);
  plain(name);
  const folder = await enterFolder(root, parent, { create: true, ...options });
  if (!folder) throw missingError(parent);

  try {
    const before = await lstatOrNull(folder.at(name));
    if (before?.isSymbolicLink()) {
      if (!options.replaceLinks) throw new NotAPlainFileError();
    } else if (before && !before.isFile()) {
      throw new NotAPlainFileError();
    }

    await removeLeftTemps(folder);
    const temp = newTempName();
    const handle = await createFileIn(folder, temp);
    try {
      if (data instanceof Readable) {
        // One piece after the other: the stream is never held whole.
        for await (const chunk of data) {
          const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Uint8Array);
          for (let offset = 0; offset < bytes.byteLength; ) {
            offset += (await handle.write(bytes, offset)).bytesWritten;
          }
        }
      } else {
        await handle.writeFile(data);
      }
      if (before?.isFile()) {
        await handle.chmod(before.mode & 0o7777).catch(() => {});
        await handle.chown(before.uid, before.gid).catch(() => {});
      } else if (options.owner) {
        // A new file: the owner's, through the open file, never through its name.
        await giveThrough(handle, options.owner);
      }
      await handle.datasync().catch(() => {});
    } catch (err) {
      await handle.close().catch(() => {});
      await unlinkName(folder.at(temp)).catch(() => {});
      throw err;
    }
    await handle.close();

    try {
      // Takes the name as it is now: a file is replaced, a link that was put
      // there meanwhile is replaced as the link it is, never written through.
      await rename(folder.at(temp), folder.at(name));
    } catch (err) {
      await unlinkName(folder.at(temp)).catch(() => {});
      const code = codeOf(err);
      if (code === "EISDIR" || code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM") {
        throw new NotAPlainFileError();
      }
      throw err;
    }
  } catch (err) {
    await folder.removeMade();
    throw err;
  } finally {
    await folder.close();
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

/** Whether `segments` lead to a folder in `root` with no link on the way. */
export async function isRealFolderInside(
  root: string,
  segments: readonly string[],
): Promise<boolean> {
  try {
    const folder = await enterFolder(root, segments);
    await folder?.close();
    return folder !== null;
  } catch {
    return false;
  }
}

export interface SeenEntry {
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
  if (segments.length === 0) {
    const base = await realRoot(root);
    const stats = base ? await lstatOrNull(base) : null;
    return stats ? { kind: kindOf(stats), stats } : null;
  }

  const { parent, name } = split(segments);
  const folder = await enterFolder(root, parent);
  if (!folder) return null;
  try {
    const stats = await lstatOrNull(folder.at(name));
    return stats ? { kind: kindOf(stats), stats } : null;
  } finally {
    await folder.close();
  }
}

export interface ListedEntry {
  name: string;
  kind: EntryKind;
}

export interface DetailedEntry extends ListedEntry {
  /** Of the name itself: a link has no size here. */
  size: number;
  modifiedAt: number;
}

/**
 * The names in a folder that are `wanted`, at most `max` of them. With a
 * limit, the folder is read one name at a time and no further than that,
 * in the order the file system keeps: never all of its names first.
 */
async function namesIn(
  folder: Folder,
  wanted?: (entry: ListedEntry) => boolean,
  max = Infinity,
): Promise<ListedEntry[]> {
  let names: ListedEntry[] = [];
  if (max === Infinity) {
    names = (await readdir(folder.self, { withFileTypes: true })).map((entry) => ({
      name: entry.name,
      kind: kindOf(entry),
    }));
    if (wanted) names = names.filter(wanted);
  } else if (max > 0) {
    const dir = await opendir(folder.self);
    try {
      for (let entry = await dir.read(); entry; entry = await dir.read()) {
        const named: ListedEntry = { name: entry.name, kind: kindOf(entry) };
        if (wanted && !wanted(named)) continue;
        names.push(named);
        if (names.length >= max) break;
      }
    } finally {
      await dir.close();
    }
  }
  // By path, it was read through its name: make sure the name still is that folder.
  if (!ANCHORED && (await realpath(folder.self)) !== folder.self) {
    throw new NotAPlainFileError();
  }
  return names;
}

/**
 * The names in the folder `segments` lead to, each with what it is by
 * itself. Null if there is no such folder.
 *
 * @throws NotAPlainFileError if the folder is a link or the way there leads
 *   through one
 */
export async function listInside(
  root: string,
  segments: readonly string[],
): Promise<ListedEntry[] | null> {
  const folder = await enterFolder(root, segments);
  if (!folder) return null;
  try {
    return await namesIn(folder);
  } finally {
    await folder.close();
  }
}

/**
 * The same, with the size and the time of each name. What is gone by then is
 * left out. With `wanted`, only the names it accepts are looked at closely and
 * listed; it sees each name with what it is by itself, in the folder's order.
 */
export async function listDetailedInside(
  root: string,
  segments: readonly string[],
  wanted?: (entry: ListedEntry) => boolean,
  /** The most names read; the rest of the folder is not read at all. */
  max = Infinity,
): Promise<DetailedEntry[] | null> {
  const folder = await enterFolder(root, segments);
  if (!folder) return null;
  try {
    const detailed: DetailedEntry[] = [];
    for (const entry of await namesIn(folder, wanted, max)) {
      const stats = await lstatOrNull(folder.at(entry.name)).catch(() => null);
      if (!stats) continue;
      const kind = kindOf(stats);
      detailed.push({
        name: entry.name,
        kind,
        size: kind === "link" ? 0 : stats.size,
        modifiedAt: stats.mtime.getTime(),
      });
    }
    return detailed;
  } finally {
    await folder.close();
  }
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
  options: {
    /** A folder that is there and cannot be read is an error, not left out. */
    strict?: boolean;
  } = {},
): AsyncGenerator<WalkedEntry> {
  let entries;
  try {
    entries = await listInside(root, segments);
  } catch (err) {
    const gone = err instanceof NotAPlainFileError || isMissing(err);
    if (!options.strict || gone) return;
    throw new Error(
      `Could not read ${segments.join("/")}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!entries) return;

  for (const entry of entries) {
    if (entry.kind !== "file" && entry.kind !== "folder") continue;
    const child = [...segments, entry.name];
    yield { segments: child, kind: entry.kind };
    if (entry.kind === "folder") yield* walkInside(root, child, options);
  }
}

/**
 * Bytes of the plain files below `root`, each folder entered through its
 * handle. A link counts as nothing, and nothing behind it is looked at. 0 if
 * there is no such folder.
 */
export async function sizeInside(
  root: string,
  options: {
    /**
     * A number something is held to (a server's backup quota): anything that
     * cannot be measured (a folder that cannot be read, a tree deeper than
     * MAX_OPEN_DEPTH) makes it fail, instead of being left out. Only a root
     * that is not there yet is 0. Without it (a number to show), what cannot
     * be read is left out.
     */
    strict?: boolean;
  } = {},
): Promise<number> {
  const strict = options.strict ?? false;
  let folder: Folder | null;
  try {
    folder = await enterFolder(root, []);
  } catch (err) {
    if (strict) throw err;
    return 0;
  }
  if (!folder) return 0;
  try {
    return await sizeOf(folder, 0, strict);
  } finally {
    await folder.close();
  }
}

/**
 * How deep a walk that holds a folder open for each level goes. A tree
 * deeper than this (none a game makes) would otherwise run the host out of
 * open files.
 */
export const MAX_OPEN_DEPTH = 100;

async function sizeOf(folder: Folder, depth: number, strict: boolean): Promise<number> {
  let names: string[];
  try {
    names = await readdir(folder.self);
  } catch (err) {
    if (strict) throw err;
    return 0;
  }
  let total = 0;
  for (const name of names) {
    let stats: Stats | null;
    try {
      // Gone since the folder was read: counts nothing.
      stats = await lstatOrNull(folder.at(name));
    } catch (err) {
      if (strict) throw err;
      stats = null;
    }
    if (!stats) continue;
    if (stats.isFile()) {
      total += stats.size;
    } else if (stats.isDirectory()) {
      if (depth >= MAX_OPEN_DEPTH) {
        if (strict) throw new Error("The folder is nested too deeply to be measured");
        continue;
      }
      let child: Folder | null;
      try {
        child = await (ANCHORED ? enterAnchored(folder, name, {}) : enterNamed(folder, name, {}));
      } catch (err) {
        // A folder that became a link meanwhile counts nothing, as a link.
        if (strict && !(err instanceof NotAPlainFileError)) throw err;
        child = null;
      }
      if (!child) continue;
      try {
        total += await sizeOf(child, depth + 1, strict);
      } finally {
        await child.close();
      }
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Removing and moving
// ---------------------------------------------------------------------------

/** Removes `name` from the folder: a link as the link it is, a folder with all that is in it. */
async function removeIn(folder: Folder, name: string, depth = 0): Promise<boolean> {
  const target = folder.at(name);

  for (let attempt = 0; attempt < 5; attempt++) {
    const seen = await lstatOrNull(target);
    if (!seen) return attempt > 0;

    if (!seen.isDirectory()) {
      // The one name and nothing else. A folder by now: look again.
      if (await unlinkName(target)) return true;
      continue;
    }

    if (depth >= MAX_OPEN_DEPTH) throw new Error("The folder is nested too deeply to be removed here");

    // A real folder is emptied through itself, not through a name that may
    // be pointed elsewhere while this goes on.
    const child = ANCHORED
      ? await enterAnchored(folder, name, {}).catch(() => null)
      : await enterNamed(folder, name, {});
    if (!child) continue;
    try {
      if (!ANCHORED && (await realpath(child.self)) !== child.self) {
        throw new NotAPlainFileError();
      }
      for (const entry of await readdir(child.self)) await removeIn(child, entry, depth + 1);
    } finally {
      await child.close();
    }

    try {
      await rmdir(target);
      return true;
    } catch (err) {
      // Gone already, or filled again in between: look once more.
      if (!isMissing(err) && codeOf(err) !== "ENOTEMPTY" && codeOf(err) !== "EEXIST") throw err;
    }
  }
  throw new NotAPlainFileError();
}

/**
 * Removes what `segments` name in `root`: a link as the link it is, a folder
 * with all that is in it. False if nothing had that name. Nothing behind a
 * link is removed.
 *
 * @throws NotAPlainFileError if the way there leads through a link
 */
export async function removeInside(root: string, segments: readonly string[]): Promise<boolean> {
  if (segments.length === 0) {
    // The server's folder itself, which is the panel's own. Should a link or
    // anything else stand where it is to be, that one name goes, and nothing
    // behind it.
    const seen = await lstatOrNull(root);
    if (!seen) return false;
    if (!seen.isDirectory()) {
      if (await unlinkName(root)) return true;
    }
    const folder = await enterFolder(root, []);
    if (!folder) return false;
    try {
      for (const entry of await readdir(folder.self)) await removeIn(folder, entry);
    } finally {
      await folder.close();
    }
    const base = await realRoot(root);
    if (base) await rmdir(base).catch(() => {});
    return true;
  }

  const { parent, name } = split(segments);
  const folder = await enterFolder(root, parent);
  if (!folder) return false;
  try {
    return await removeIn(folder, name);
  } finally {
    await folder.close();
  }
}

/** A folder that is filled as fast as it is emptied is given up on. */
const CLEAR_MAX_MS = 30 * 60_000;

/**
 * Removes what `segments` name in `root`, a folder nobody needs any more,
 * also where removeInside cannot: nested deeper than folders are held open
 * here, or made without the right to change it. What is in a folder below
 * comes up into it, so no more than three are open at once, and each folder
 * gets its owner's rights back first. Links go as the links they are.
 *
 * The rights are set by name, and a name may be pointed elsewhere in that
 * moment. So this is only for a process that has no more rights than whoever
 * writes in the folder has (CloudNet's files helper, which runs as the
 * plugins do), never for the servers' host.
 */
export async function clearInside(root: string, segments: readonly string[]): Promise<void> {
  const { parent, name } = split(segments);
  const around = await enterFolder(root, parent);
  if (!around) return;
  const until = Date.now() + CLEAR_MAX_MS;
  const enter = ANCHORED ? enterAnchored : enterNamed;
  /** Removes `entry`, or opens it where it is a folder. */
  async function unlinkedOrOpened(folder: Folder, entry: string): Promise<Folder | null> {
    if (await unlinkName(folder.at(entry))) return null;
    await chmod(folder.at(entry), 0o700).catch((err: unknown) => {
      if (!isMissing(err)) throw err;
    });
    return enter(folder, entry, {});
  }
  try {
    const top = await unlinkedOrOpened(around, name);
    if (!top) return;
    try {
      const own = randomBytes(6).toString("hex");
      let moved = 0;
      for (let names = await readdir(top.self); names.length; names = await readdir(top.self)) {
        if (Date.now() > until) throw new Error("The folder is filled again while it is removed");
        for (const entry of names) {
          const child = await unlinkedOrOpened(top, entry);
          if (!child) continue;
          try {
            for (const below of await readdir(child.self)) {
              const folder = await unlinkedOrOpened(child, below);
              if (!folder) continue;
              await folder.close();
              await rename(child.at(below), top.at(`.${own}-${moved++}`));
            }
          } finally {
            await child.close();
          }
          // Filled again in between: its turn comes again.
          await rmdir(top.at(entry)).catch((err: unknown) => {
            if (!isMissing(err) && codeOf(err) !== "ENOTEMPTY" && codeOf(err) !== "EEXIST") throw err;
          });
        }
      }
    } finally {
      await top.close();
    }
    await rmdir(around.at(name)).catch((err: unknown) => {
      if (!isMissing(err)) throw err;
    });
  } finally {
    await around.close();
  }
}

/**
 * Gives what `from` names in `root` the name `to`, creating the folders on
 * the way to it (each given to `options.owner`, as WriteOptions says). A
 * link is moved as the link it is; what is moved keeps its owner.
 *
 * @throws NotAPlainFileError if either way leads through a link
 * @throws ENOENT if nothing has the name `from`
 */
export async function moveInside(
  root: string,
  from: readonly string[],
  to: readonly string[],
  options: Pick<WriteOptions, "owner"> = {},
): Promise<void> {
  const source = split(from);
  const target = split(to);

  const fromFolder = await enterFolder(root, source.parent);
  try {
    const toFolder = await enterFolder(root, target.parent, { create: true, owner: options.owner });
    if (!toFolder) throw missingError(target.parent);
    try {
      if (!fromFolder || !(await lstatOrNull(fromFolder.at(source.name)))) {
        throw missingError(from);
      }
      await rename(fromFolder.at(source.name), toFolder.at(target.name));
    } catch (err) {
      await toFolder.removeMade();
      throw err;
    } finally {
      await toFolder.close();
    }
  } finally {
    await fromFolder?.close();
  }
}

// ---------------------------------------------------------------------------
// A folder held open: a whole tree gone through, or built, one folder at a time
// ---------------------------------------------------------------------------

/** Who owns something, by number. */
export interface Owner {
  uid: number;
  gid: number;
}

/**
 * A folder that was reached without following a link and is held open, so a
 * whole tree can be gone through (or built) one folder at a time, without the
 * way down being looked up again for every name in it. Everything is done
 * through it: a name in it is never followed, and on Linux the folder is
 * named through its handle (see the top of this file). The caller closes it.
 */
export interface HeldFolder {
  /** The names in it, each with what it is by itself. */
  names(): Promise<ListedEntry[]>;
  /** What `name` is by itself, a link as a link; null if nothing has that name. */
  look(name: string): Promise<Stats | null>;
  /**
   * The plain file `name`, opened to read and checked to be the file that
   * was looked at. Null if nothing has that name.
   *
   * @throws NotAPlainFileError for anything else: a link, a folder, a pipe
   */
  openFile(name: string): Promise<OpenedFile | null>;
  /** What the link `name` points to, as it is written. Nothing behind it is looked at. */
  readLink(name: string): Promise<string>;
  /**
   * The folder `name` in it, entered without following a link. Null if
   * nothing has that name, or a file does.
   *
   * @throws NotAPlainFileError if it is a link
   */
  enter(name: string): Promise<HeldFolder | null>;
  /** Creates the file `name`, open to write. EEXIST if anything has the name, a link to nowhere included. */
  createFile(name: string): Promise<FileHandle>;
  /** Creates the folder `name`. EEXIST if anything has the name. */
  createFolder(name: string): Promise<void>;
  /** Creates the link `name` to `target`, which is not looked at. EEXIST if anything has the name. */
  createLink(name: string, target: string): Promise<void>;
  /** Gives the link `name` itself (never what it points to) an owner and a time. */
  setLink(name: string, set: { owner?: Owner; mtime?: Date }): Promise<void>;
  /** Gives the folder itself a mode, a time and an owner, through its handle where it has one. */
  setOwn(set: { mode?: number; mtime?: Date; owner?: Owner }): Promise<void>;
  close(): Promise<void>;
}

function held(folder: Folder): HeldFolder {
  return {
    names: () => namesIn(folder),
    look: (name) => lstatOrNull(folder.at(name)),
    openFile: (name) => openFileIn(folder, name, "read"),
    // readlink never follows the last part of a path: the link is read.
    readLink: (name) => readlink(folder.at(name)),

    async enter(name) {
      const child = ANCHORED ? await enterAnchored(folder, name, {}) : await enterNamed(folder, name, {});
      if (!child) return null;
      // By path, a folder on the way may have been pointed elsewhere meanwhile.
      if (!ANCHORED && (await realpath(child.self)) !== child.self) {
        await child.close();
        throw new NotAPlainFileError();
      }
      return held(child);
    },

    createFile: (name) => createFileIn(folder, name),
    // Neither follows a link in the name's place: both fail with EEXIST.
    createFolder: async (name) => {
      await mkdir(folder.at(name));
    },
    createLink: (name, target) => symlink(target, folder.at(name)),

    async setLink(name, set) {
      const link = folder.at(name);
      if (set.owner) await lchown(link, set.owner.uid, set.owner.gid);
      if (set.mtime) await lutimes(link, set.mtime, set.mtime);
    },

    async setOwn(set) {
      // The owner first: a change of owner may take bits of the mode away.
      if (folder.handle) {
        if (set.owner) await folder.handle.chown(set.owner.uid, set.owner.gid);
        if (set.mode !== undefined) await folder.handle.chmod(set.mode);
        if (set.mtime) await folder.handle.utimes(set.mtime, set.mtime);
        return;
      }
      if ((await realpath(folder.self)) !== folder.self) throw new NotAPlainFileError();
      if (set.owner) await chown(folder.self, set.owner.uid, set.owner.gid);
      if (set.mode !== undefined) await chmod(folder.self, set.mode);
      if (set.mtime) await utimes(folder.self, set.mtime, set.mtime);
    },

    close: () => folder.close(),
  };
}

/**
 * The folder `segments` lead to in `root`, held open; null if there is none.
 * The caller closes it.
 *
 * @throws NotAPlainFileError if the way there leads through a link
 */
export async function holdFolderInside(root: string, segments: readonly string[]): Promise<HeldFolder | null> {
  const folder = await enterFolder(root, segments);
  return folder && held(folder);
}
