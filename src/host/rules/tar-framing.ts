import { Transform } from "node:stream";
import { HostError } from "../errors";
import { TAR_LONG_HEADER_MAX_BYTES } from "../paths";

/**
 * The framing of a tar of a server's folder on its way between hosts, the
 * same wherever it is read: by the target as it arrives
 * (local/folder-transfer.ts), and by the panel as it passes through on its
 * way there (lib/moves/pass-through.ts). Each header is checked before the
 * tar reader sees it.
 */

const BLOCK = 512;

function refuse(message: string): never {
  throw new HostError("REFUSED", message);
}

/** A name as a message may show it: quoted, and never longer than a line. */
function shown(name: string): string {
  return JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name);
}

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
export function tarFraming(): Transform {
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
