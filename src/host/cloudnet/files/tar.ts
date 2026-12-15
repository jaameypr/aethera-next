import { HostError } from "../../errors";
import type { HeldFolder } from "../../local/contained-file";
import { NotAPlainFileError } from "../../local/contained-file";
import { FILE_DEPTH_MAX, isFileName, isOwnName } from "../../protocol/cloudnet-files";

/**
 * The archive of a static service's folder: a tar of plain files and real
 * folders, and nothing else. The CloudNet runner holds no npm package, so
 * this is its own, and small: it writes one form and reads only that form.
 *
 * Both ends are hostile. What is packed is written by plugins while it is
 * read: a file is read to the size its header said and no further, filled up
 * with zeros when it shrank, and links, pipes and devices are left out. What
 * is unpacked is bytes again: every name is checked as one of an order's, an
 * entry's folder must be one this archive made, nothing is ever replaced,
 * and counts and sizes are capped.
 */

const BLOCK = 512;
const READ_BYTES = 256 * 1024;
/** What a size field of 11 octal digits holds. */
const OCTAL_SIZE_MAX = 0o77777777777;
const PAX_MAX_BYTES = 64 * 1024;

export interface TarLimits {
  entries: number;
  /** What the files hold together, unpacked. */
  bytes: number;
}

export interface Packed {
  entries: number;
  bytes: number;
  /** Not in the archive: a link, a pipe, or gone before it was read. */
  skipped: number;
  /** In it, with zeros at their end: files that got shorter while they were read. */
  cut: number;
}

interface Entry {
  path: string[];
  kind: "file" | "folder";
  size: number;
  mode: number;
  /** Seconds since 1970. */
  mtime: number;
}

function bad(message: string): never {
  throw new HostError("REFUSED", `The archive is refused: ${message}`);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function ustar(name: string, type: "0" | "5" | "x", size: number, mode: number, mtime: number): Buffer {
  const block = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number) =>
    block.write(`${value.toString(8).padStart(length - 1, "0")}\0`, at, length, "latin1");
  block.write(name, 0, 100, "latin1");
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(Math.min(Math.max(0, mtime), OCTAL_SIZE_MAX), 136, 12);
  block.write("        ", 148, 8, "latin1");
  block.write(type, 156, 1, "latin1");
  block.write("ustar\0" + "00", 257, 8, "latin1");
  octal(checksum(block), 148, 7);
  block.write(" ", 155, 1, "latin1");
  return block;
}

function checksum(block: Buffer): number {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  return sum;
}

/** One "<length> <key>=<value>\n" record; the length counts itself. */
function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.from(` ${key}=${value}\n`);
  let length = rest.byteLength + 1;
  while (String(length).length + rest.byteLength !== length) length = String(length).length + rest.byteLength;
  return Buffer.concat([Buffer.from(String(length)), rest]);
}

const padding = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** The blocks in front of an entry's bytes: with a pax header where plain ustar does not hold its name or size. */
export function entryHeader(entry: Entry): Buffer {
  const name = `${entry.path.join("/")}${entry.kind === "folder" ? "/" : ""}`;
  const type = entry.kind === "folder" ? "5" : "0";
  const plain = /^[\x20-\x7e]+$/.test(name) && name.length <= 100;
  const small = entry.size <= OCTAL_SIZE_MAX;
  if (plain && small) return ustar(name, type, entry.size, entry.mode, entry.mtime);
  const records = Buffer.concat([
    ...(plain ? [] : [paxRecord("path", name)]),
    ...(small ? [] : [paxRecord("size", String(entry.size))]),
  ]);
  return Buffer.concat([
    ustar("PaxHeader", "x", records.byteLength, 0o644, entry.mtime),
    records,
    padding(records.byteLength),
    ustar(plain ? name : "long-name", type, small ? entry.size : 0, entry.mode, entry.mtime),
  ]);
}

/**
 * The tar of everything in `folder`, piece by piece, and what it came to.
 * A file or folder that is there and cannot be read fails the whole: a
 * backup that leaves something out without a word is none. `leftOut` says
 * what is left out on purpose, by its name and how deep below `folder` it is.
 */
export async function* packFolder(
  folder: HeldFolder,
  limits: TarLimits,
  leftOut: (name: string, depth: number) => boolean,
): AsyncGenerator<Buffer, Packed> {
  const sum: Packed = { entries: 0, bytes: 0, skipped: 0, cut: 0 };

  function count(size: number): void {
    sum.entries++;
    sum.bytes += size;
    if (sum.entries > limits.entries) throw new HostError("TOO_LARGE", `The folder holds more than ${limits.entries} files`);
    if (sum.bytes > limits.bytes) throw new HostError("TOO_LARGE", "The folder holds more than an archive may");
  }

  async function* file(parent: HeldFolder, path: string[]): AsyncGenerator<Buffer> {
    let opened;
    try {
      opened = await parent.openFile(path[path.length - 1]);
    } catch (err) {
      if (!(err instanceof NotAPlainFileError)) throw unreadable(path, err);
    }
    if (!opened) {
      sum.skipped++;
      return;
    }
    const { handle, size } = opened;
    try {
      const stats = await handle.stat();
      count(size);
      yield entryHeader({ path, kind: "file", size, mode: stats.mode & 0o777, mtime: Math.floor(stats.mtimeMs / 1000) });
      let left = size;
      while (left > 0) {
        const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, left));
        const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, size - left);
        if (bytesRead === 0) break;
        left -= bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
      // It shrank while it was read: its header said how much comes.
      if (left > 0) sum.cut++;
      while (left > 0) {
        const zeros = Buffer.alloc(Math.min(READ_BYTES, left));
        left -= zeros.byteLength;
        yield zeros;
      }
      yield padding(size);
    } finally {
      await handle.close();
    }
  }

  async function* walk(at: HeldFolder, path: string[]): AsyncGenerator<Buffer> {
    let names;
    try {
      names = await at.names();
    } catch (err) {
      throw unreadable(path, err);
    }
    for (const { name } of names) {
      if (leftOut(name, path.length)) continue;
      const below = [...path, name];
      const stats = isFileName(name) ? await at.look(name) : null;
      if (stats?.isFile()) {
        yield* file(at, below);
        continue;
      }
      if (!stats?.isDirectory()) {
        sum.skipped++;
        continue;
      }
      if (below.length > FILE_DEPTH_MAX) throw new HostError("TOO_LARGE", "The folder is nested too deeply");
      let child: HeldFolder | null;
      try {
        child = await at.enter(name);
      } catch (err) {
        if (!(err instanceof NotAPlainFileError)) throw unreadable(below, err);
        child = null;
      }
      if (!child) {
        sum.skipped++;
        continue;
      }
      try {
        count(0);
        yield entryHeader({
          path: below,
          kind: "folder",
          size: 0,
          mode: stats.mode & 0o777,
          mtime: Math.floor(stats.mtimeMs / 1000),
        });
        yield* walk(child, below);
      } finally {
        await child.close();
      }
    }
  }

  yield* walk(folder, []);
  yield Buffer.alloc(2 * BLOCK);
  return sum;
}

function unreadable(path: string[], err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === undefined) return err instanceof Error ? err : new Error(String(err));
  return new Error(`Could not read ${path.join("/") || "the service's folder"} (${code})`);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Bytes that come in pieces, taken as they are needed. */
class ByteSource {
  private readonly pieces: AsyncIterator<Uint8Array>;
  private held: Buffer = Buffer.alloc(0);

  constructor(source: AsyncIterable<Uint8Array>) {
    this.pieces = source[Symbol.asyncIterator]();
  }

  /** At least one byte and at most `max`, or null at the end. */
  async some(max: number): Promise<Buffer | null> {
    while (this.held.byteLength === 0) {
      const { done, value } = await this.pieces.next();
      if (done) return null;
      this.held = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    const part = this.held.subarray(0, max);
    this.held = this.held.subarray(part.byteLength);
    return part;
  }

  async exactly(length: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let left = length; left > 0; ) {
      const part = await this.some(left);
      if (!part) bad("it ends in the middle of an entry");
      parts.push(part);
      left -= part.byteLength;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  async close(): Promise<void> {
    await this.pieces.return?.();
  }
}

function octalField(block: Buffer, at: number, length: number): number {
  const digits = block.toString("latin1", at, at + length).replace(/[\0 ]+$/, "");
  if (!/^[0-7]{1,12}$/.test(digits)) bad("a number in it is none");
  return parseInt(digits, 8);
}

function textField(block: Buffer, at: number, length: number): string {
  const end = block.indexOf(0, at);
  return block.toString("latin1", at, end < 0 || end > at + length ? at + length : end);
}

function paxFields(data: Buffer): { path?: string; size?: number } {
  const fields: { path?: string; size?: number } = {};
  for (let at = 0; at < data.byteLength; ) {
    const space = data.indexOf(0x20, at);
    const digits = space < 0 ? "" : data.toString("latin1", at, space);
    if (!/^[1-9]\d{0,5}$/.test(digits)) bad("a header in it is broken");
    const end = at + Number(digits);
    const equals = data.indexOf(0x3d, space);
    if (end > data.byteLength || data[end - 1] !== 0x0a || equals < 0 || equals >= end) bad("a header in it is broken");
    const key = data.toString("latin1", space + 1, equals);
    const value = data.toString("utf-8", equals + 1, end - 1);
    if (key === "path" && fields.path === undefined) fields.path = value;
    else if (key === "size" && fields.size === undefined && /^\d{1,15}$/.test(value)) fields.size = Number(value);
    else bad("a header in it is not one of a service's backup");
    at = end;
  }
  return fields;
}

/** What is done with each entry: its bytes must be taken to their end. */
export interface TarSink {
  folder(path: string[], mode: number, mtime: number): Promise<void>;
  file(path: string[], mode: number, mtime: number, data: AsyncIterable<Buffer>): Promise<void>;
}

/**
 * Reads an archive packFolder made, and refuses any other: a link, a device,
 * a pipe, a name that leaves the folder or is CloudNet's own, more than
 * `limits`, or anything behind its end.
 */
export async function readTar(source: AsyncIterable<Uint8Array>, limits: TarLimits, sink: TarSink): Promise<TarLimits> {
  const bytes = new ByteSource(source);
  const sum = { entries: 0, bytes: 0 };
  let pax: { path?: string; size?: number } | null = null;
  try {
    for (;;) {
      const block = await bytes.exactly(BLOCK);
      if (block.every((byte) => byte === 0)) {
        if (pax) bad("it ends in the middle of an entry");
        if (!(await bytes.exactly(BLOCK)).every((byte) => byte === 0)) bad("its end is none");
        if (await bytes.some(1)) bad("there is more behind its end");
        return sum;
      }
      if (block.toString("latin1", 257, 265) !== "ustar\0" + "00" || block[345] !== 0) bad("it is not a tar of this kind");
      if (octalField(block, 148, 8) !== checksum(block)) bad("a checksum in it does not hold");
      const type = block.toString("latin1", 156, 157);
      const size = pax?.size ?? octalField(block, 124, 12);

      if (type === "x") {
        if (pax || size < 1 || size > PAX_MAX_BYTES) bad("a header in it is broken");
        pax = paxFields(await bytes.exactly(size));
        await bytes.exactly(padding(size).byteLength);
        continue;
      }
      if (type !== "0" && type !== "5") bad("it holds something that is neither a file nor a folder");

      const name = pax?.path ?? textField(block, 0, 100);
      pax = null;
      const path = name.split("/");
      if (type === "5" && path.pop() !== "") bad("a folder in it is named like a file");
      if (path.length < 1 || path.length > FILE_DEPTH_MAX) bad("a path in it is nested too deeply");
      if (!path.every(isFileName) || path.some(isOwnName)) bad("a path in it leaves the service's folder");
      sum.entries++;
      sum.bytes += size;
      if (sum.entries > limits.entries || sum.bytes > limits.bytes) bad("it holds more than it may");
      const mode = octalField(block, 100, 8) & 0o777;
      const mtime = octalField(block, 136, 12);

      if (type === "5") {
        if (size !== 0) bad("a folder in it has bytes");
        await sink.folder(path, mode, mtime);
        continue;
      }
      let left = size;
      const data = (async function* () {
        while (left > 0) {
          const part = await bytes.some(Math.min(left, READ_BYTES));
          if (!part) bad("it ends in the middle of a file");
          left -= part.byteLength;
          yield part;
        }
      })();
      await sink.file(path, mode, mtime, data);
      if (left > 0) throw new Error("A file of the archive was not read to its end");
      await bytes.exactly(padding(size).byteLength);
    }
  } finally {
    await bytes.close().catch(() => {});
  }
}

/** For an archive that is only checked: nothing is kept. */
export const NO_SINK: TarSink = {
  folder: async () => {},
  file: async (_path, _mode, _mtime, data) => {
    for await (const part of data) void part;
  },
};

/**
 * Unpacks into `target`, an empty folder: each folder is made before what is
 * in it and entered without following a link, each file is made new. What
 * has a name already, put there by anybody meanwhile, ends it.
 */
export async function unpackInto(target: HeldFolder, source: AsyncIterable<Uint8Array>, limits: TarLimits): Promise<TarLimits> {
  interface Level {
    name: string;
    folder: HeldFolder;
    mode: number;
    mtime: number;
  }
  const open: Level[] = [];

  async function leave(): Promise<void> {
    const level = open.pop()!;
    try {
      // After what is in it: a new file changes its folder's time.
      await level.folder.setOwn({ mode: level.mode | 0o700, mtime: new Date(level.mtime * 1000) });
    } finally {
      await level.folder.close();
    }
  }

  /** The open folder an entry at `path` is in: an archive names a folder before what it holds. */
  async function parentOf(path: string[]): Promise<HeldFolder> {
    const parent = path.slice(0, -1);
    while (open.length > parent.length || open.some((level, i) => level.name !== parent[i])) await leave();
    if (open.length !== parent.length) bad("a file in it comes before its folder");
    return open.length ? open[open.length - 1].folder : target;
  }

  try {
    const sum = await readTar(source, limits, {
      folder: async (path, mode, mtime) => {
        const parent = await parentOf(path);
        const name = path[path.length - 1];
        await parent.createFolder(name).catch(named(path));
        const folder = await parent.enter(name);
        if (!folder) throw new NotAPlainFileError();
        open.push({ name, folder, mode, mtime });
      },
      file: async (path, mode, mtime, data) => {
        const parent = await parentOf(path);
        const handle = await parent.createFile(path[path.length - 1]).catch(named(path));
        try {
          for await (const part of data) {
            for (let at = 0; at < part.byteLength; ) at += (await handle.write(part, at)).bytesWritten;
          }
          await handle.chmod(mode | 0o600);
          await handle.utimes(mtime, mtime);
        } finally {
          await handle.close();
        }
      },
    });
    while (open.length) await leave();
    return sum;
  } finally {
    for (const level of open) await level.folder.close().catch(() => {});
  }
}

function named(path: string[]): (err: NodeJS.ErrnoException) => never {
  return (err) => {
    if (err.code === "EEXIST") bad(`${path.join("/")} is in it twice`);
    throw err;
  };
}
