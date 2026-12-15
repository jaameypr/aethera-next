import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import {
  restoreGrowth,
  RESTORE_LIMITS,
  TAR_LONG_HEADER_MAX_BYTES,
  walkArchive,
  type RestoreDisk,
  type RestoreGrowth,
} from "@/host/local/backup-archives";

// What a restore adds to a disk, counted from the archive the user chose,
// before anything of it is unpacked: archives made by hand to look small.

let root: string;
let serverDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-growth-"));
  serverDir = path.join(root, "server");
  await mkdir(serverDir);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const KiB = 1024;
const ext4: RestoreDisk = { block: 4096, gross: false };

/** A 512-byte ustar header, its size in octal or, past 8 GiB, in base 256. */
function header(name: string, size: number, type = "0"): Buffer {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, "utf8");
  b.write("0000644\0", 100);
  b.write("0000000\0", 108);
  b.write("0000000\0", 116);
  if (size < 8 ** 11) {
    b.write(size.toString(8).padStart(11, "0") + "\0", 124);
  } else {
    b[124] = 0x80;
    let n = BigInt(size);
    for (let i = 135; i > 124; i--) {
      b[i] = Number(n & BigInt(0xff));
      n >>= BigInt(8);
    }
  }
  b.write("00000000000\0", 136);
  b.write("        ", 148);
  b.write(type, 156);
  b.write("ustar\0", 257);
  b.write("00", 263);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return b;
}

const pad = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);

/** An entry: its header and its data. */
const entry = (name: string, data = "", type = "0") => Buffer.concat([header(name, Buffer.byteLength(data), type), pad(Buffer.from(data))]);

async function archive(parts: Buffer[], end = true): Promise<string> {
  const file = path.join(root, `a-${Math.random().toString(16).slice(2)}.tar.gz`);
  await writeFile(file, gzipSync(Buffer.concat([...parts, ...(end ? [Buffer.alloc(1024)] : [])])));
  return file;
}

const always = () => true;
const refused = () => new Error("refused");

describe("the growth of a restore", () => {
  it("counts every folder an entry's path makes, named or not, as a block and an inode, each once", async () => {
    const deep = "world/a/b/c/d/e/f/g/h";
    const file = await archive([entry(`${deep}/one.dat`, "x"), entry(`${deep}/two.dat`, "y")]);

    const growth = await restoreGrowth(file, serverDir, undefined, ext4, always, refused);

    // Nine folders that are not there, and two files.
    expect(growth).toEqual({ bytes: 11 * 4096, inodes: 11 });
  });

  it("counts nothing for a folder that is there, named or not", async () => {
    await mkdir(path.join(serverDir, "world", "region"), { recursive: true });
    const file = await archive([entry("world/", "", "5"), entry("world/region/r.0.0.mca", "x")]);

    expect(await restoreGrowth(file, serverDir, undefined, ext4, always, refused)).toEqual({ bytes: 4096, inodes: 1 });
  });

  it("refuses more entries, deeper paths and more folders than a restore takes", async () => {
    const limits = { ...RESTORE_LIMITS, entries: 3, depth: 4 };
    const many = await archive(["a", "b", "c", "d"].map((name) => entry(name, "x")));
    await expect(restoreGrowth(many, serverDir, undefined, ext4, always, refused, undefined, limits)).rejects.toThrow(
      /more than 3 entries/,
    );
    const deep = await archive([entry("a/b/c/d/e", "x")]);
    await expect(restoreGrowth(deep, serverDir, undefined, ext4, always, refused, undefined, limits)).rejects.toThrow(
      /deeper than 4 folders/,
    );
    // One entry whose path makes more folders than entries may be.
    const folders = await archive([entry("a/b/c/d/e/f/g", "x")]);
    await expect(
      restoreGrowth(folders, serverDir, undefined, ext4, always, refused, undefined, { ...limits, depth: 64 }),
    ).rejects.toThrow(/more folders than a restore takes/);
    expect(RESTORE_LIMITS).toEqual({ entries: 200_000, depth: 64, folderNameBytes: 64 * 1024 * 1024 });
  });

  it("counts a file in the disk's own blocks, at least 4 KiB", async () => {
    const file = await archive([entry("a.dat", "x"), entry("b.dat", "y".repeat(70 * KiB))]);

    expect(await restoreGrowth(file, serverDir, undefined, { block: 64 * KiB, gross: false }, always, refused)).toEqual({
      bytes: 3 * 64 * KiB,
      inodes: 2,
    });
    expect((await restoreGrowth(file, serverDir, undefined, { block: 512, gross: false }, always, refused)).bytes).toBe(
      4096 + 72 * KiB,
    );
  });

  it("subtracts a file it writes over, but not on a disk that copies on write", async () => {
    await writeFile(path.join(serverDir, "same.dat"), "z".repeat(64 * KiB));
    const file = await archive([entry("same.dat", "x".repeat(64 * KiB))]);
    // What it takes, as the system says (Windows does not: its size).
    const blocks = (await stat(path.join(serverDir, "same.dat"))).blocks;
    const taken = Number.isFinite(blocks) ? blocks * 512 : 64 * KiB;

    expect(await restoreGrowth(file, serverDir, undefined, ext4, always, refused)).toEqual({
      bytes: Math.max(0, 64 * KiB - taken),
      inodes: 0,
    });
    expect(await restoreGrowth(file, serverDir, undefined, { block: 4096, gross: true }, always, refused)).toEqual({
      bytes: 64 * KiB,
      inodes: 0,
    });
  });

  it("tells, on a disk that copies on write, what of the total the files it writes over take now", async () => {
    await writeFile(path.join(serverDir, "same.dat"), "z".repeat(64 * KiB));
    const file = await archive([entry("same.dat", "x".repeat(64 * KiB)), entry("new.dat", "n")]);
    const blocks = (await stat(path.join(serverDir, "same.dat"))).blocks;
    const taken = Number.isFinite(blocks) ? blocks * 512 : 64 * KiB;
    const asked: Array<[RestoreGrowth, number]> = [];
    const fits = (growth: RestoreGrowth, writtenOver: number) => {
      asked.push([{ ...growth }, writtenOver]);
      return true;
    };

    await restoreGrowth(file, serverDir, undefined, { block: 4096, gross: true }, fits, refused);

    // Counted whole, less what a disk that frees it would not need.
    const over = 64 * KiB - Math.max(0, 64 * KiB - taken);
    expect(asked).toEqual([
      [{ bytes: 64 * KiB, inodes: 0 }, over],
      [{ bytes: 64 * KiB + 4096, inodes: 1 }, over],
    ]);
    // Where what is written over is freed, there is none.
    asked.length = 0;
    await restoreGrowth(file, serverDir, undefined, ext4, fits, refused);
    expect(asked.map(([, writtenOver]) => writtenOver)).toEqual([0, 0]);
  });

  it("refuses an entry that does not fit from its header, before a byte of it is inflated", async () => {
    // A terabyte said, and 8 MiB of nothing behind it, a few KiB packed:
    // read to its end, it would end the archive first.
    const file = await archive([header("huge.bin", 2 ** 40), Buffer.alloc(8 * 1024 * KiB)], false);
    const asked: RestoreGrowth[] = [];
    const fits = (growth: RestoreGrowth) => {
      asked.push({ ...growth });
      return growth.bytes <= 1024 ** 3;
    };

    await expect(restoreGrowth(file, serverDir, undefined, ext4, fits, refused)).rejects.toThrow(/^refused$/);
    expect(asked).toEqual([{ bytes: 2 ** 40, inodes: 1 }]);
  });

  it("reads on past a folder whose header says it has a size", async () => {
    const file = await archive([Buffer.concat([header("world/", 100, "5")]), entry("world/level.dat", "level")]);

    const growth = await restoreGrowth(file, serverDir, undefined, ext4, always, refused);

    expect(growth).toEqual({ bytes: 2 * 4096, inodes: 2 });
  }, 5000);
});

describe("the walk through an archive", () => {
  /** A PAX record "<length> <key>=<value>\n" of `bytes` bytes in all. */
  function paxRecord(bytes: number): Buffer {
    const digits = String(bytes).length;
    const value = "v".repeat(bytes - digits - " comment=\n".length);
    const text = `${bytes} comment=${value}\n`;
    expect(Buffer.byteLength(text)).toBe(bytes);
    return Buffer.from(text);
  }

  it("refuses a long header past the most one may hold, before it is held whole", async () => {
    const big = paxRecord(TAR_LONG_HEADER_MAX_BYTES + 1);
    const file = await archive([header("PaxHeader", big.length, "x"), pad(big), entry("world/level.dat", "x")]);

    await expect(walkArchive(file, (_h, stream, next) => (stream.resume(), next()))).rejects.toThrow(
      /header of more than 1048576 bytes/,
    );
  });

  it.each([
    ["PAX", "x"],
    ["GNU long name", "L"],
  ])("refuses an empty %s header: after one, tar-stream reads its headers at other places than the cap", async (_what, type) => {
    // After an empty long header tar-stream takes the padding of the next
    // entry for a long header, and reads its next header 100 bytes later:
    // there, a PAX header of 2 MiB; where the cap reads, a broken block.
    const big = paxRecord(2 * 1024 * KiB);
    const file = await archive([
      header("LongHeader", 0, type),
      entry("a.dat", "x".repeat(100)),
      Buffer.alloc(100, 0x41),
      header("PaxHeader", big.length, "x"),
      pad(big),
      entry("world/level.dat", "x"),
    ]);
    const names: string[] = [];

    await expect(
      walkArchive(file, (h, stream, next) => {
        names.push(h.name);
        stream.resume();
        next();
      }),
    ).rejects.toThrow(/^The archive cannot be read: an empty long header$/);
    expect(names).toEqual([]);
  });

  it("reads one within it as tar-stream does, with the names and sizes it says", async () => {
    const small = paxRecord(4096);
    const file = await archive([header("PaxHeader", small.length, "x"), pad(small), entry("world/level.dat", "x")]);
    const names: string[] = [];

    await walkArchive(file, (h, stream, next) => {
      names.push(h.name);
      stream.resume();
      next();
    });

    expect(names).toEqual(["world/level.dat"]);
    expect(TAR_LONG_HEADER_MAX_BYTES).toBe(1024 * 1024);
  });
});
