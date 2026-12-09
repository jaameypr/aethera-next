import { crc32 } from "node:zlib";

/**
 * Zips written byte by byte: archiver cannot write one whose entries share
 * their bytes. Every entry is stored (not compressed), dated 1980-01-01.
 */

/** The date 1980-01-01 as a zip writes it. */
const DOS_DATE = (1 << 5) | 1;

function localEntry(name: Buffer, data: Buffer, crc: number): Buffer {
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(DOS_DATE, 12);
  head.writeUInt32LE(crc, 14);
  head.writeUInt32LE(data.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(name.length, 26);
  return Buffer.concat([head, name, data]);
}

function centralEntry(name: Buffer, size: number, crc: number, offset: number): Buffer {
  const head = Buffer.alloc(46);
  head.writeUInt32LE(0x02014b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(20, 6);
  head.writeUInt16LE(DOS_DATE, 14);
  head.writeUInt32LE(crc, 16);
  head.writeUInt32LE(size, 20);
  head.writeUInt32LE(size, 24);
  head.writeUInt16LE(name.length, 28);
  head.writeUInt32LE(offset, 42);
  return Buffer.concat([head, name]);
}

/**
 * A zip of `files`, each an entry of its own, and `copies` more entries in
 * its directory that all point at one stored `blob`: what is unpacked is
 * `copies` times the blob, from one copy of it in the zip.
 */
export function overlappingZip(options: {
  blob: Buffer;
  copies: number;
  name: (index: number) => string;
  files?: Record<string, Buffer | string>;
}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [fileName, content] of Object.entries(options.files ?? {})) {
    const name = Buffer.from(fileName);
    const data = Buffer.from(content);
    const crc = crc32(data);
    const entry = localEntry(name, data, crc);
    central.push(centralEntry(name, data.length, crc, at));
    parts.push(entry);
    at += entry.length;
  }

  const blobCrc = crc32(options.blob);
  const blobAt = at;
  const blob = localEntry(Buffer.from("blob"), options.blob, blobCrc);
  parts.push(blob);
  at += blob.length;
  for (let i = 0; i < options.copies; i++) {
    central.push(centralEntry(Buffer.from(options.name(i)), options.blob.length, blobCrc, blobAt));
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}
