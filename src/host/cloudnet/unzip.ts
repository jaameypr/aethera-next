import { inflateRawSync } from "node:zlib";

/**
 * One file out of a zip, by its exact name: CloudNet's launcher comes in
 * one. The zip is checked against its pinned SHA-256 before it is read, and
 * what comes out against its own; this only has to find it and to stay
 * within its bounds. Throws for anything it does not read: another
 * compression, encryption, zip64, a file larger than `max`.
 */

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
const END_BYTES = 22;
/** The end's comment: at most this long. */
const COMMENT_MAX = 0xffff;

export function unzipOne(zip: Buffer, name: string, max: number): Buffer {
  let end = -1;
  for (let at = zip.length - END_BYTES; at >= 0 && at >= zip.length - END_BYTES - COMMENT_MAX; at--) {
    if (zip.readUInt32LE(at) === END) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("Not a zip");
  const entries = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < entries; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== ENTRY) throw new Error("The zip's list of files cannot be read");
    const nameBytes = zip.readUInt16LE(at + 28);
    const skip = nameBytes + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (zip.toString("utf-8", at + 46, at + 46 + nameBytes) !== name) {
      at += 46 + skip;
      continue;
    }
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const local = zip.readUInt32LE(at + 42);
    if (flags & 1) throw new Error(`${name} in the zip is encrypted`);
    if (size > max) throw new Error(`${name} in the zip is larger than ${max} bytes`);
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== LOCAL) throw new Error(`${name} in the zip cannot be read`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + packed > zip.length) throw new Error(`${name} in the zip is cut off`);
    const data = zip.subarray(start, start + packed);
    if (method !== 0 && method !== 8) throw new Error(`${name} in the zip is packed in a way this does not read`);
    const out = method === 0 ? Buffer.from(data) : inflateRawSync(data, { maxOutputLength: max });
    if (out.length !== size) throw new Error(`${name} in the zip is not as long as it says`);
    return out;
  }
  throw new Error(`The zip holds no ${name}`);
}
