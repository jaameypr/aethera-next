import { createHash, type Hash } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import tar from "tar-stream";
import { receiveMargin } from "./backups";
import {
  holdFolderInside,
  lookInside,
  MAX_OPEN_DEPTH,
  NotAPlainFileError,
  removeInside,
  type HeldFolder,
  type OpenedFile,
  type Owner,
} from "./contained-file";
import { HostError } from "../errors";
import { LISTING_PARTS_MAX, TAR_LONG_HEADER_MAX_BYTES } from "../paths";
import type { FolderListing } from "../types";

/**
 * A server's folder on its way from one host to another (a move): listed the
 * same way on both hosts, so the panel can compare the two; sent as one
 * uncompressed tar in the order of the listing; and written on the other
 * host into a folder of the move's own.
 *
 * A server's folder holds what the game and its mods and plugins wrote, so
 * every name in it is reached through contained-file: a link is listed and
 * sent as the link it is and never followed, and on Linux the way down goes
 * through open folder handles.
 *
 * What arrives comes from another host, through the panel, and is trusted no
 * more than that host is: its framing is checked before the tar reader sees
 * it, every name is checked before anything is made for it, nothing is
 * written through a link or into a folder that did not arrive before it, and
 * no more arrives than the source's listing said. What a failed receive
 * wrote is removed again.
 */

/** The game's user in a server's container: everything of a server's folder belongs to it. */
const GAME_USER: Owner = { uid: 1000, gid: 1000 };
/** Bytes read from a file at a time. */
const READ_BYTES = 256 * 1024;
/** How far the packing of a folder may be ahead of the reader of its stream. */
const PACK_AHEAD_BYTES = 1024 * 1024;
/** A path inside the folder, as a tar names it, at most; one name in it, in bytes. */
const PATH_MAX_CHARS = 4096;
const NAME_MAX_BYTES = 255;
/** A link's target, at most. */
const LINK_MAX_CHARS = 4096;
const BLOCK = 512;

/** Whether this process may hand what it writes to the game's user. */
function runsAsRoot(): boolean {
  return process.getuid?.() === 0;
}

function refuse(message: string): never {
  throw new HostError("REFUSED", message);
}

function notThere(): HostError {
  return new HostError("NOT_FOUND", "The folder is not there");
}

/** A name as a message may show it: quoted, and never longer than a line. */
function shown(name: string): string {
  return JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name);
}

function changed(segments: readonly string[]): Error {
  return new Error(`${shown(segments.join("/"))} changed while the folder was read`);
}

const byCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// Going through a folder
// ---------------------------------------------------------------------------

interface Visitor {
  /** A folder, before what is in it. */
  folder(segments: string[], stats: Stats): Promise<void>;
  /** A plain file, opened without following a link; the walk closes it. */
  file(segments: string[], stats: Stats, opened: OpenedFile): Promise<void>;
  link(segments: string[], stats: Stats, target: string): Promise<void>;
  /** A socket, a pipe, a device: never read. */
  other(segments: string[], stats: Stats): void;
}

/**
 * Every entry below `root`, depth first, the names of each folder in the
 * order of their UTF-16 code units, a folder before what is in it. A link is
 * met as a link. Anything that is not what it was a moment before (a name
 * gone, a folder that became a link, a file that is not a file) ends the
 * walk: a move must not leave something out without a word.
 */
async function walk(root: string, visit: Visitor): Promise<void> {
  const top = await holdFolderInside(root, []);
  if (!top) throw notThere();
  try {
    await walkIn(top, [], visit);
  } finally {
    await top.close();
  }
}

async function walkIn(folder: HeldFolder, at: readonly string[], visit: Visitor): Promise<void> {
  const names = (await folder.names()).map((entry) => entry.name).sort(byCodeUnits);
  for (const name of names) {
    const segments = [...at, name];
    // Gone since the folder was read, or a name this system does not give
    // back as it is (not UTF-8): either way, not a folder to move as it is.
    const stats = await folder.look(name);
    if (!stats) throw changed(segments);

    if (stats.isSymbolicLink()) {
      await visit.link(segments, stats, await folder.readLink(name));
    } else if (stats.isDirectory()) {
      if (segments.length >= MAX_OPEN_DEPTH) {
        throw new Error(`${shown(segments.join("/"))} is nested too deeply to be moved`);
      }
      await visit.folder(segments, stats);
      const child = await folder.enter(name).catch((err) => {
        if (err instanceof NotAPlainFileError) return null;
        throw err;
      });
      if (!child) throw changed(segments);
      try {
        await walkIn(child, segments, visit);
      } finally {
        await child.close();
      }
    } else if (stats.isFile()) {
      const opened = await folder.openFile(name).catch((err) => {
        if (err instanceof NotAPlainFileError) return null;
        throw err;
      });
      if (!opened) throw changed(segments);
      try {
        await visit.file(segments, stats, opened);
      } finally {
        await opened.handle.close();
      }
    } else {
      visit.other(segments, stats);
    }
  }
}

/**
 * SHA-256 (hex) of the first `size` bytes of an open file, read in pieces;
 * null if the file holds more or fewer bytes than that by now.
 */
export async function hashOpened(handle: FileHandle, size: number): Promise<string | null> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_BYTES);
  let read = 0;
  for (;;) {
    // One byte more than is left: says whether the file grew.
    const want = Math.min(buffer.length, size - read + 1);
    const { bytesRead } = await handle.read(buffer, 0, want, read);
    if (bytesRead === 0) break;
    read += bytesRead;
    if (read > size) return null;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return read === size ? hash.digest("hex") : null;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

/**
 * What the folder `root` holds (types.ts, FolderListing): the same on every
 * host for the same entries, whatever their owner, mode or time.
 * NOT_FOUND if there is no such folder.
 */
export async function listFolder(root: string): Promise<FolderListing> {
  const listing = { files: 0, folders: 0, links: 0, others: 0, bytes: 0 };
  const whole = createHash("sha256");
  const parts: { name: string; digest: string }[] = [];
  let tops = 0;
  let part: { name: string; hash: Hash } | null = null;
  const asRoot = runsAsRoot();
  let foreign = 0;

  const endPart = () => {
    if (part) parts.push({ name: part.name, digest: part.hash.digest("hex") });
    part = null;
  };
  const line = (segments: string[], fields: unknown[]) => {
    const text = `${JSON.stringify([segments.join("/"), ...fields])}\n`;
    whole.update(text);
    if (segments.length === 1) {
      endPart();
      // No more parts than a listing names: a folder with more at its top has none.
      if (++tops <= LISTING_PARTS_MAX) part = { name: segments[0], hash: createHash("sha256") };
    }
    part?.hash.update(text);
  };
  const owned = (stats: Stats) => {
    if (asRoot && (stats.uid !== GAME_USER.uid || stats.gid !== GAME_USER.gid)) foreign++;
  };

  await walk(root, {
    async folder(segments, stats) {
      owned(stats);
      listing.folders++;
      line(segments, ["d"]);
    },
    async file(segments, stats, opened) {
      owned(stats);
      const digest = await hashOpened(opened.handle, opened.size);
      if (digest === null) throw changed(segments);
      listing.files++;
      listing.bytes += opened.size;
      line(segments, ["f", opened.size, digest]);
    },
    async link(segments, stats, target) {
      owned(stats);
      listing.links++;
      line(segments, ["l", target]);
    },
    other(_segments, stats) {
      owned(stats);
      listing.others++;
    },
  });
  endPart();

  return {
    ...listing,
    digest: whole.digest("hex"),
    parts: tops <= LISTING_PARTS_MAX ? parts : [],
    foreign: asRoot ? foreign : null,
  };
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** Adds an entry without data (a folder, a link) and waits until it is in the tar. */
function addEntry(pack: tar.Pack, header: tar.Headers): Promise<void> {
  return new Promise((resolve, reject) => {
    const sink = pack.entry(header, (err) => (err ? reject(err) : resolve()));
    // A failure reaches the callback; an "error" nobody listens to would be thrown.
    sink.on("error", () => {});
  });
}

/**
 * Adds a file, read through its open handle as far as the reader of the tar
 * has room. It must hold exactly the bytes its header says: a file that
 * grew or shrank meanwhile fails the tar.
 */
async function addFile(
  pack: tar.Pack,
  room: () => Promise<void>,
  segments: string[],
  stats: Stats,
  opened: OpenedFile,
): Promise<void> {
  const { handle, size } = opened;
  let settle: (err?: Error | null) => void = () => {};
  const done = new Promise<void>((resolve, reject) => (settle = (err) => (err ? reject(err) : resolve())));
  done.catch(() => {});
  const sink = pack.entry(
    { name: segments.join("/"), type: "file", size, mode: stats.mode, mtime: stats.mtime },
    (err) => settle(err),
  );
  sink.on("error", () => {});

  let sent = 0;
  for (;;) {
    await room();
    // One byte more than is left: says whether the file grew.
    const want = Math.min(READ_BYTES, size - sent + 1);
    // A new buffer each time: the tar holds on to what it was given until it is read.
    const buffer = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(buffer, 0, want, sent);
    if (bytesRead === 0) break;
    sent += bytesRead;
    if (sent > size) throw changed(segments);
    sink.write(buffer.subarray(0, bytesRead));
  }
  if (sent !== size) throw changed(segments);
  sink.end();
  await done;
}

/**
 * A web stream of what `produce` packs, made as it is read: packing starts
 * with the first read and is never more than about PACK_AHEAD_BYTES ahead of
 * the reader. A failure of `produce` fails the stream; a reader that stops
 * stops `produce` at its next wait for room.
 */
function packedStream(
  produce: (pack: tar.Pack, room: () => Promise<void>) => Promise<void>,
): ReadableStream<Uint8Array> {
  const pack = tar.pack();
  const queue: Uint8Array[] = [];
  let queued = 0;
  let ended = false;
  let failure: Error | null = null;
  let stopped = false;
  let started = false;
  let wakeReader = () => {};
  let wakeWriter = () => {};

  pack.on("data", (chunk: Buffer) => {
    queue.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    queued += chunk.byteLength;
    wakeReader();
  });
  pack.on("end", () => {
    ended = true;
    wakeReader();
  });
  pack.on("error", (err: Error) => {
    failure ??= err;
    wakeReader();
    wakeWriter();
  });

  async function room(): Promise<void> {
    for (;;) {
      if (stopped) throw new Error("The reader of the folder stopped");
      if (failure) throw failure;
      if (queued <= PACK_AHEAD_BYTES) return;
      await new Promise<void>((resolve) => (wakeWriter = resolve));
    }
  }

  function fail(err: unknown): void {
    failure ??= err instanceof Error ? err : new Error(String(err));
    // Without the error: the entry under way would throw it again.
    pack.destroy();
    wakeReader();
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!started) {
          started = true;
          produce(pack, room).then(() => pack.finalize(), fail);
        }
        for (;;) {
          if (failure) return controller.error(failure);
          const chunk = queue.shift();
          if (chunk) {
            queued -= chunk.byteLength;
            wakeWriter();
            return controller.enqueue(chunk);
          }
          if (ended) return controller.close();
          await new Promise<void>((resolve) => (wakeReader = resolve));
        }
      },
      cancel() {
        stopped = true;
        pack.destroy();
        wakeWriter();
      },
    },
    // Nothing is packed before somebody reads.
    { highWaterMark: 0 },
  );
}

/**
 * The folder `root` as one uncompressed tar, in the order of its listing:
 * folders with their mode and time, files with theirs, links as links.
 * What is none of these is left out (the panel moves no folder that has
 * any). NOT_FOUND if there is no such folder.
 */
export async function sendFolder(root: string): Promise<ReadableStream<Uint8Array>> {
  if ((await lookInside(root, []))?.kind !== "folder") throw notThere();
  return packedStream((pack, room) =>
    walk(root, {
      async folder(segments, stats) {
        await room();
        await addEntry(pack, { name: segments.join("/"), type: "directory", mode: stats.mode, mtime: stats.mtime });
      },
      file: (segments, stats, opened) => addFile(pack, room, segments, stats, opened),
      async link(segments, stats, target) {
        await room();
        await addEntry(pack, {
          name: segments.join("/"),
          type: "symlink",
          linkname: target,
          mode: stats.mode,
          mtime: stats.mtime,
        });
      },
      other() {},
    }),
  );
}

// ---------------------------------------------------------------------------
// The framing of what arrives
// ---------------------------------------------------------------------------

/** What the kinds of entry a move never sends are, for the message that refuses one. */
const OTHER_KINDS: Record<string, string> = {
  "1": "a hard link",
  "3": "a character device",
  "4": "a block device",
  "6": "a pipe",
  "7": "a contiguous file",
  g: "a global header",
  L: "a long name of GNU tar",
  K: "a long link of GNU tar",
};

/** What a long header may say of an entry: its name and its link's target, nothing else. */
const LONG_HEADER_KEYS = new Set(["path", "linkpath"]);

/** An empty block, as tar-stream sees one: nothing outside the checksum. */
function isEmptyBlock(block: Buffer): boolean {
  for (let i = 0; i < BLOCK; i++) {
    if ((i < 148 || i >= 156) && block[i] !== 0) return false;
  }
  return true;
}

/**
 * The size field of a header, read the way tar-stream reads it, for the
 * forms tar writes: octal digits (after blanks, before NULs or blanks), or
 * a positive base-256 number. Anything else is refused.
 */
function sizeField(field: Buffer): number {
  if (field[0] & 0x80) {
    if (field[0] !== 0x80) refuse("Not the size of an entry");
    let size = 0;
    for (let i = 1; i < field.length; i++) size = size * 256 + field[i];
    if (!Number.isSafeInteger(size)) refuse("Not the size of an entry");
    return size;
  }
  let i = 0;
  while (i < field.length && field[i] === 0x20) i++;
  let digits = "";
  while (i < field.length && field[i] >= 0x30 && field[i] <= 0x37) digits += String.fromCharCode(field[i++]);
  for (; i < field.length; i++) {
    if (field[i] !== 0 && field[i] !== 0x20) refuse("Not the size of an entry");
  }
  return digits ? parseInt(digits, 8) : 0;
}

/** Whether a header's own name is empty or ends with "/": tar-stream takes such a file for a folder. */
function namedAsFolder(block: Buffer): boolean {
  let end = block.indexOf(0);
  if (end === -1 || end > 100) end = 100;
  return end === 0 || block[end - 1] === 0x2f;
}

/** Refuses a long header that says more than an entry's names, read the way tar-stream reads it. */
function checkLongHeader(data: Buffer): void {
  let rest = data;
  while (rest.length) {
    let i = 0;
    while (i < rest.length && rest[i] !== 0x20) i++;
    const length = parseInt(rest.subarray(0, i).toString(), 10);
    if (!length) return;
    const record = rest.subarray(i + 1, length - 1).toString();
    const at = record.indexOf("=");
    if (at === -1) return;
    const key = record.slice(0, at);
    if (!LONG_HEADER_KEYS.has(key)) refuse(`A header that says more of an entry than its names (${shown(key)})`);
    rest = rest.subarray(length);
  }
}

/** Bytes after `size` up to the next block. */
const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/**
 * Passes a tar on as it is, header by header checked before the tar reader
 * sees it: only files, folders, links and the long headers that name them,
 * none larger than TAR_LONG_HEADER_MAX_BYTES (tar-stream holds one whole in
 * memory), none that changes the size of an entry, no folder or link with
 * data. The tar reader and this find every header at the same place.
 */
function tarFraming(): Transform {
  const header = Buffer.alloc(BLOCK);
  let filled = 0;
  /** Bytes of data (and padding) still to pass before the next header. */
  let skip = 0;
  let long: Buffer | null = null;
  let longFilled = 0;
  let longPadding = 0;

  function onHeader(block: Buffer): void {
    if (isEmptyBlock(block)) return;
    const type = String.fromCharCode(block[156]);
    const size = sizeField(block.subarray(124, 136));
    switch (type) {
      case "0":
      case "\0":
        if (namedAsFolder(block)) refuse("A file whose header names a folder");
        skip = size + padding(size);
        return;
      case "5":
      case "2":
        if (size !== 0) refuse("A folder or a link that holds data");
        return;
      case "x":
        if (size > TAR_LONG_HEADER_MAX_BYTES) refuse("A header larger than the names of one entry can be");
        // tar-stream would take what follows the entry after an empty one
        // for another long header, and so no longer read what is checked here.
        if (size === 0) refuse("An empty long header");
        long = Buffer.alloc(size);
        longFilled = 0;
        longPadding = padding(size);
        return;
      default:
        refuse(`An entry of a kind a move does not take: ${OTHER_KINDS[type] ?? "unknown"}`);
    }
  }

  return new Transform({
    transform(chunk: Uint8Array, _encoding, done) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      try {
        let at = 0;
        while (at < data.length) {
          if (skip > 0) {
            const n = Math.min(skip, data.length - at);
            skip -= n;
            at += n;
          } else if (long) {
            const n = Math.min(long.length - longFilled, data.length - at);
            data.copy(long, longFilled, at, at + n);
            longFilled += n;
            at += n;
            if (longFilled === long.length) {
              checkLongHeader(long);
              long = null;
              skip = longPadding;
            }
          } else {
            const n = Math.min(BLOCK - filled, data.length - at);
            data.copy(header, filled, at, at + n);
            filled += n;
            at += n;
            if (filled === BLOCK) {
              filled = 0;
              onHeader(header);
            }
          }
        }
        done(null, data);
      } catch (err) {
        done(err as Error);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Receiving
// ---------------------------------------------------------------------------

/** The parts of an entry's name: a path inside the folder, plain, nothing that leads out of it. */
function entrySegments(raw: unknown, isFolder: boolean): string[] {
  if (typeof raw !== "string") refuse("An entry without a name");
  const name = isFolder && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (!name || name.length > PATH_MAX_CHARS || name.startsWith("/") || /[\\\0]/.test(name)) {
    refuse(`Not a name inside the folder: ${shown(raw)}`);
  }
  const segments = name.split("/");
  if (segments.length > MAX_OPEN_DEPTH) refuse(`${shown(name)} is nested too deeply`);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || Buffer.byteLength(segment) > NAME_MAX_BYTES) {
      refuse(`Not a name inside the folder: ${shown(raw)}`);
    }
  }
  return segments;
}

function modeOf(header: tar.Headers): number {
  const mode = header.mode;
  if (typeof mode !== "number" || !Number.isSafeInteger(mode) || mode < 0) refuse("Not the mode of an entry");
  return mode & 0o777;
}

function timeOf(header: tar.Headers): Date {
  const time = header.mtime;
  if (!(time instanceof Date) || !Number.isFinite(time.getTime())) refuse("Not the time of an entry");
  return time;
}

function sizeOf(header: tar.Headers): number {
  const size = header.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) refuse("Not the size of an entry");
  return size;
}

function linkTarget(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > LINK_MAX_CHARS || value.includes("\0")) {
    refuse("Not the target of a link");
  }
  return value;
}

/** Reads an entry to its end: a folder or a link has no data (the framing saw to that). */
async function drained(entry: AsyncIterable<unknown>): Promise<void> {
  const data = entry[Symbol.asyncIterator]();
  while (!(await data.next()).done) {
    // nothing to keep
  }
}

async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  for (let at = 0; at < chunk.length; ) at += (await handle.write(chunk, at)).bytesWritten;
}

/**
 * Builds a received tree in the folder `root` holds: entry by entry, each
 * checked, made through the folder it is in (held open, never reached
 * through a link), counted against what the source said it had.
 */
function receivedTree(root: HeldFolder, expect: { entries: number; bytes: number }) {
  const owner = runsAsRoot() ? GAME_USER : undefined;
  const seen = new Set<string>();
  /** The folders that arrived: the only ones anything else may arrive in. */
  const folders = new Set<string>();
  const made: { segments: string[]; mode: number; mtime: Date }[] = [];
  /** The folders on the way to the last entry, held open; the root first. */
  const stack: { name: string; folder: HeldFolder }[] = [{ name: "", folder: root }];
  let entries = 0;
  let bytes = 0;

  /** The folder `segments` lead to, which arrived before: entered from the folders held open. */
  async function folderAt(segments: readonly string[]): Promise<HeldFolder> {
    let depth = 0;
    while (depth < stack.length - 1 && depth < segments.length && stack[depth + 1].name === segments[depth]) depth++;
    while (stack.length - 1 > depth) await stack.pop()!.folder.close();
    for (let i = depth; i < segments.length; i++) {
      if (!folders.has(segments.slice(0, i + 1).join("/"))) refuse("A folder that did not arrive");
      const next = await stack[stack.length - 1].folder.enter(segments[i]);
      if (!next) throw new Error(`${shown(segments.join("/"))} is not there any more`);
      stack.push({ name: segments[i], folder: next });
    }
    return stack[stack.length - 1].folder;
  }

  async function take(entry: tar.Entry): Promise<void> {
    const header = entry.header;
    if (++entries > expect.entries) refuse(`More entries arrive than the folder had (${expect.entries})`);
    const kind = header.type;
    if (kind !== "file" && kind !== "directory" && kind !== "symlink") {
      refuse(`An entry of a kind a move does not take: ${String(kind)}`);
    }
    const segments = entrySegments(header.name, kind === "directory");
    const key = segments.join("/");
    if (seen.has(key)) refuse(`${shown(key)} arrives twice`);
    seen.add(key);
    const parent = segments.slice(0, -1);
    // Never into anything but a folder that arrived before: not through a
    // link that did, nor into a folder that is not there yet.
    if (parent.length && !folders.has(parent.join("/"))) refuse(`${shown(key)} arrives before the folder it is in`);
    const name = segments[segments.length - 1];
    const mode = modeOf(header);
    const mtime = timeOf(header);

    if (kind === "directory") {
      await drained(entry);
      await (await folderAt(parent)).createFolder(name);
      folders.add(key);
      // Its mode and time once all is in it (see finish).
      made.push({ segments, mode, mtime });
    } else if (kind === "symlink") {
      const target = linkTarget(header.linkname);
      await drained(entry);
      const folder = await folderAt(parent);
      await folder.createLink(name, target);
      if (owner) await folder.setLink(name, { owner });
      await folder.setLink(name, { mtime }).catch(() => {});
    } else {
      const size = sizeOf(header);
      if (bytes + size > expect.bytes) refuse(`More bytes arrive than the folder had (${expect.bytes})`);
      const handle = await (await folderAt(parent)).createFile(name);
      try {
        let written = 0;
        for await (const chunk of entry as AsyncIterable<Buffer>) {
          written += chunk.length;
          if (written > size) throw new Error(`${shown(key)} holds more than its header says`);
          await writeAll(handle, chunk);
        }
        if (written !== size) throw new Error(`${shown(key)} arrived cut short`);
        if (owner) await handle.chown(owner.uid, owner.gid);
        await handle.chmod(mode);
        await handle.utimes(mtime, mtime);
      } finally {
        await handle.close();
      }
      bytes += size;
    }
  }

  /**
   * The folders' modes and times, now that all is in them: the deepest
   * first, as a folder's mode may keep what is below it from being reached.
   */
  async function finish(): Promise<void> {
    for (const one of [...made].sort((a, b) => b.segments.length - a.segments.length)) {
      await (await folderAt(one.segments)).setOwn({ owner, mode: one.mode, mtime: one.mtime });
    }
    if (owner) await root.setOwn({ owner });
  }

  async function close(): Promise<void> {
    while (stack.length) await stack.pop()!.folder.close().catch(() => {});
  }

  return { take, finish, close, received: () => ({ entries, bytes }) };
}

/** Writes the tar `stream` brings into the empty folder `target`. */
async function unpack(
  target: string,
  stream: ReadableStream<Uint8Array>,
  expect: { entries: number; bytes: number },
): Promise<{ entries: number; bytes: number }> {
  const root = await holdFolderInside(target, []);
  if (!root) throw new Error("The folder of the move is not there any more");
  const tree = receivedTree(root, expect);

  const source = Readable.fromWeb(stream as unknown as Parameters<typeof Readable.fromWeb>[0]);
  const framing = tarFraming();
  const extract = tar.extract();
  // Listening for entries before the first byte can arrive.
  const entries = extract[Symbol.asyncIterator]();
  const stop = (err: Error) => extract.destroy(err);
  source.on("error", stop);
  framing.on("error", stop);
  source.pipe(framing).pipe(extract);

  try {
    for await (const entry of { [Symbol.asyncIterator]: () => entries }) await tree.take(entry);
    await tree.finish();
    return tree.received();
  } finally {
    await tree.close();
    source.destroy();
    framing.destroy();
    extract.destroy();
  }
}

const MIB = 1024 * 1024;

/**
 * Writes a tar of sendFolder into the folder `target`, which is made for it
 * and must not be there yet. `expect` is what the source's listing said:
 * more entries or bytes are refused at once, and so is a tar the disk has
 * not room for, before anything of it is read. On any failure what was
 * written is removed again.
 */
export async function receiveFolder(
  target: string,
  stream: ReadableStream<Uint8Array>,
  options: {
    expect: { entries: number; bytes: number };
    /** Bytes free on the disk a directory is on. */
    freeBytes: (dir: string) => Promise<number>;
  },
): Promise<{ entries: number; bytes: number }> {
  const { expect } = options;
  const parent = path.dirname(target);
  let made = false;
  try {
    await mkdir(parent, { recursive: true });
    const needed = expect.bytes + receiveMargin(expect.bytes);
    const free = await options.freeBytes(parent);
    if (needed > free) {
      refuse(
        `Not enough free space for the server's folder: ${Math.ceil(needed / MIB)} MiB needed ` +
          `(with room to spare), ${Math.floor(free / MIB)} MiB free`,
      );
    }
    // Made here and nowhere else: a folder of the move that is there is another try's.
    await mkdir(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "EEXIST") refuse("A copy for this move is there already");
      throw err;
    });
    made = true;
    return await unpack(target, stream, expect);
  } catch (err) {
    await stream.cancel().catch(() => {});
    if (made) await removeInside(target, []).catch(() => {});
    throw err;
  }
}
