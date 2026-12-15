import { crc32, deflateRawSync } from "node:zlib";

/**
 * A zip written byte by byte, with entries no zip program writes: any name,
 * mode, flag, method and size, whatever the data is.
 */
export interface MadeEntry {
  name: string;
  data?: Buffer | string;
  /** The unix mode, as `0o120777` for a link; none where it is left out. */
  mode?: number;
  flags?: number;
  /** 0 stored, 8 deflated (the default). */
  method?: number;
  /** What the zip says it unpacks to, where that is not the truth. */
  size?: number;
}

export function madeZip(entries: MadeEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = Buffer.from(e.data ?? "");
    const method = e.method ?? 8;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const flags = (e.flags ?? 0) | 0x800;
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(flags, 2);
    fields.writeUInt16LE(method, 4);
    fields.writeUInt16LE(33, 8);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(e.size ?? data.length, 18);
    fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), fields, name, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((e.mode ?? 0) << 16) >>> 0, 6);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), fields, tail, name]));
    parts.push(local);
    at += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}
