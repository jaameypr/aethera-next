import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import archiver from "archiver";
import yauzl from "yauzl";
import {
  ZIP_MAX_ENTRIES,
  ZIP_NAMES_MAX_BYTES,
  convertWorldZip,
  convertZipToTarGz,
  entryName,
  importStagedArchive,
} from "../../host/local/backup-archives";
import { overlappingZip } from "./overlap-zip";

let root: string;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-ziplimits-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.AETHERA_MAX_UPLOAD_BYTES;
});

async function writeZip(
  build: (archive: archiver.Archiver) => void,
  options: archiver.ArchiverOptions = {},
): Promise<string> {
  const file = path.join(root, `z${++counter}.zip`);
  const archive = archiver("zip", options);
  const done = pipeline(archive, createWriteStream(file));
  build(archive);
  await archive.finalize();
  await done;
  return file;
}

async function namesIn(file: string): Promise<string[]> {
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      names.push(header.name);
      stream.resume();
      stream.on("end", next);
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(file).pipe(createGunzip()).pipe(extract);
  });
  return names;
}

const exists = (file: string) =>
  readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)));

describe("limits on converting a zip", () => {
  it("refuses more than ZIP_MAX_ENTRIES entries and leaves no output", async () => {
    const started = Date.now();
    const zip = await writeZip(
      (archive) => {
        for (let i = 0; i <= ZIP_MAX_ENTRIES; i++) archive.append("", { name: `e/${i}`, store: true });
      },
      { store: true },
    );
    console.log(`zip with ${ZIP_MAX_ENTRIES + 1} entries built in ${Date.now() - started} ms`);
    const out = path.join(root, "many.tar.gz");

    // The code lets the page say it in the user's language.
    await expect(convertZipToTarGz(zip, out)).rejects.toMatchObject({
      message: "The zip holds more than 200000 entries",
      code: "ZIP_ENTRIES",
    });
    expect(await exists(out)).toBe(false);
  }, 120_000);

  it("refuses an entry that would take the unpacked size over the upload limit", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = "1000";
    const zip = await writeZip((a) => {
      a.append("a".repeat(600), { name: "small" });
      a.append("b".repeat(1001), { name: "big" });
    });
    const out = path.join(root, "big.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toThrow(/^The zip unpacks to more than 1000/);
    expect(await exists(out)).toBe(false);
  });

  it("names the upload limit it unpacks past as a size, with a code and the limit for the page", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(3 * 1024 * 1024);
    const zip = await writeZip((a) => a.append(Buffer.alloc(3 * 1024 * 1024 + 1), { name: "big" }));
    const out = path.join(root, "past-upload-limit.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toMatchObject({
      message: "The zip unpacks to more than 3 MiB",
      code: "ZIP_TOO_LARGE",
      limit: 3 * 1024 * 1024,
    });
    expect(await exists(out)).toBe(false);
  });

  it("leaves a link entry out", async () => {
    const zip = await writeZip((a) => {
      a.append("data", { name: "world/level.dat" });
      a.symlink("world/link", "/etc/passwd");
    });
    const out = path.join(root, "link.tar.gz");

    const paths = await convertZipToTarGz(zip, out);

    expect(paths).toEqual(["world/level.dat"]);
    expect(await namesIn(out)).toEqual(["world/level.dat"]);
  });

  it("renames entries, leaves out those renamed to null, and re-checks what it returns", async () => {
    const zip = await writeZip((a) => {
      a.append("1", { name: "pack/world/level.dat" });
      a.append("2", { name: "pack/readme.txt" });
      a.append("3", { name: "pack/evil" });
      a.append("4", { name: "pack/abs" });
    });
    const out = path.join(root, "rename.tar.gz");

    const paths = await convertZipToTarGz(zip, out, undefined, (name) => {
      if (name === "pack/readme.txt") return null;
      if (name === "pack/evil") return "../outside";
      if (name === "pack/abs") return "/etc/x";
      return name.replace(/^pack\//, "");
    });

    expect(paths).toEqual(["world/level.dat"]);
    expect(await namesIn(out)).toEqual(["world/level.dat"]);
  });

  it("makes the backup import fail with the reason and keep no partial file", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = "1000";
    const zip = await writeZip((a) => a.append("b".repeat(1001), { name: "world/big" }));
    const importDir = path.join(root, "imports");
    await mkdir(importDir, { recursive: true });

    await expect(importStagedArchive(importDir, zip, "x.zip")).rejects.toThrow(
      /^The uploaded file is not a backup archive that can be read \(The zip unpacks to more than 1000/,
    );
    expect(await readdir(importDir)).toEqual([]);
  });

  it("leaves the converted file of another import that has the same name", async () => {
    const zip = await writeZip((a) => a.append("level", { name: "world/level.dat" }));
    const importDir = path.join(root, "imports-clash");
    await mkdir(importDir, { recursive: true });
    // Two imports of the same name in the same millisecond.
    const now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const other = path.join(importDir, `${now}-x.tar.gz.part`);
    await writeFile(other, "another import's");

    try {
      await expect(importStagedArchive(importDir, zip, "x.zip")).rejects.toThrow(/EEXIST/);
    } finally {
      vi.restoreAllMocks();
    }
    expect(await readFile(other, "utf-8")).toBe("another import's");
  });

  it("fails the conversion, and leaves no output, when the rename callback throws", async () => {
    const zip = await writeZip((a) => a.append("x", { name: "a" }));
    const out = path.join(root, "throws.tar.gz");

    await expect(
      convertZipToTarGz(zip, out, undefined, () => {
        throw new Error("rename broke");
      }),
    ).rejects.toThrow("rename broke");
    expect(await exists(out)).toBe(false);
  });

  it("leaves out a rename result that is a drive letter or holds a NUL byte", async () => {
    const zip = await writeZip((a) => {
      a.append("1", { name: "keep" });
      a.append("2", { name: "drive" });
      a.append("3", { name: "nul" });
    });
    const out = path.join(root, "drive.tar.gz");

    const paths = await convertZipToTarGz(zip, out, undefined, (name) =>
      name === "drive" ? "C:/x" : name === "nul" ? "a\u0000b" : name,
    );

    expect(paths).toEqual(["keep"]);
    expect(await namesIn(out)).toEqual(["keep"]);
  });

  it("does not convert a zip with a drive-letter entry name", async () => {
    const zip = await writeZip((a) => {
      a.append("1", { name: "keep" });
      a.append("2", { name: "C:\\x" });
    });
    const out = path.join(root, "drivezip.tar.gz");

    const paths = await convertZipToTarGz(zip, out).catch(() => "failed");

    expect(paths === "failed" || (Array.isArray(paths) && !paths.some((n) => /^[a-zA-Z]:/.test(n)))).toBe(true);
    if (paths === "failed") expect(await exists(out)).toBe(false);
  });

  it("fails, and leaves no output, when an entry is larger than its record says", async () => {
    const zip = await writeZip((a) => a.append("z".repeat(500), { name: "f" }));
    const bytes = await readFile(zip);
    const at = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(10, at + 24);
    await writeFile(zip, bytes);
    const out = path.join(root, "lie.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toThrow();
    expect(await exists(out)).toBe(false);
  });
});

describe("a world zip", () => {
  it("is opened once, and its directory read once, for all its checks and its conversion", async () => {
    const level = randomBytes(100);
    const region = randomBytes(50_000);
    const zip = await writeZip((a) => {
      a.append(Buffer.from("readme"), { name: "other/readme.txt" });
      a.append(level, { name: "My World/level.dat" });
      a.append(region, { name: "My World/region/r.0.0.mca" });
      a.append(Buffer.from("mac"), { name: "__MACOSX/My World/._level.dat" });
    });
    const opens = vi.spyOn(yauzl, "open");
    const reads = vi.spyOn(yauzl.ZipFile.prototype, "readEntry");
    const out = path.join(root, "once.tar.gz");
    const rooms: number[] = [];

    const world = await convertWorldZip(zip, out, undefined, async (bytes) => void rooms.push(bytes));

    expect(world).toEqual({ names: ["world/level.dat", "world/region/r.0.0.mca"], unpacked: 50_100 });
    expect(await namesIn(out)).toEqual(["world/level.dat", "world/region/r.0.0.mca"]);
    expect(rooms).toHaveLength(1);
    expect(opens).toHaveBeenCalledTimes(1);
    // One read of each of the 4 entries of the directory, and the one that finds its end.
    expect(reads).toHaveBeenCalledTimes(5);
    opens.mockRestore();
    reads.mockRestore();
  });

  it("is refused when the names of its entries take more than they may in all, before anything is written", async () => {
    const long = "n".repeat(60_000);
    const count = Math.ceil(ZIP_NAMES_MAX_BYTES / 60_000) + 1;
    const zip = await writeZip((a) => {
      a.append(Buffer.from("level"), { name: "world/level.dat" });
      for (let i = 0; i < count; i++) a.append(Buffer.alloc(0), { name: `other/${i}${long}`, store: true });
    });
    const out = path.join(root, "names.tar.gz");

    await expect(convertWorldZip(zip, out)).rejects.toMatchObject({ code: "ZIP_NAMES" });
    expect(await exists(out)).toBe(false);
  }, 60_000);
});

describe("a zip whose entries share their bytes", () => {
  const OVERLAP = "The zip's entries overlap; it is refused";

  /** The reviewer's zip: 200 entries of its directory point at one stored 1 MiB of random bytes. */
  async function sharedBlobZip(): Promise<string> {
    const file = path.join(root, `z${++counter}.zip`);
    await writeFile(
      file,
      overlappingZip({
        blob: randomBytes(1024 * 1024),
        copies: 200,
        name: (i) => `world/region/r.${i}.0.mca`,
        files: { "world/level.dat": "level" },
      }),
    );
    return file;
  }

  it("is refused before anything is written, also as a world", async () => {
    const zip = await sharedBlobZip();
    const out = path.join(root, "overlap.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toThrow(OVERLAP);
    expect(await exists(out)).toBe(false);
    await expect(convertWorldZip(zip, out)).rejects.toThrow(OVERLAP);
    expect(await exists(out)).toBe(false);
  });

  it("makes the backup import fail with that reason and keep no file", async () => {
    const zip = await sharedBlobZip();
    const importDir = path.join(root, "imports-overlap");
    await mkdir(importDir, { recursive: true });

    await expect(importStagedArchive(importDir, zip, "x.zip")).rejects.toThrow(
      `The uploaded file is not a backup archive that can be read (${OVERLAP})`,
    );
    expect(await readdir(importDir)).toEqual([]);
  });

  it("is refused when an entry runs into the zip's directory", async () => {
    const bytes = overlappingZip({ blob: Buffer.from("x".repeat(100)), copies: 1, name: () => "a" });
    // The entry's record says it is 150 bytes: its end is in the directory.
    const at = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(150, at + 20);
    bytes.writeUInt32LE(150, at + 24);
    const zip = path.join(root, `z${++counter}.zip`);
    await writeFile(zip, bytes);
    const out = path.join(root, "into-directory.tar.gz");

    await expect(convertZipToTarGz(zip, out)).rejects.toThrow(OVERLAP);
    expect(await exists(out)).toBe(false);
  });

  it("is not what an ordinary zip is: folders, streamed entries and zip64 records convert", async () => {
    for (const forceZip64 of [false, true]) {
      const zip = await writeZip(
        (a) => {
          a.append("", { name: "world/" });
          a.append("level", { name: "world/level.dat" });
          a.append(Readable.from([Buffer.from("streamed "), Buffer.from("region")]), { name: "world/region/r.0.0.mca" });
          a.append("x".repeat(5000), { name: "world/data/raids.dat", store: true });
          a.append("", { name: "world/empty.txt" });
        },
        { forceZip64 } as archiver.ArchiverOptions,
      );
      const out = path.join(root, `ordinary-${counter}.tar.gz`);

      const paths = await convertZipToTarGz(zip, out);

      expect(paths).toEqual([
        "world/level.dat",
        "world/region/r.0.0.mca",
        "world/data/raids.dat",
        "world/empty.txt",
      ]);
      expect(await namesIn(out)).toEqual(paths);
    }
  });
});

describe("the size of what a zip converts to", () => {
  it("stops a conversion whose output grows past its limit, and leaves no output", async () => {
    const zip = await writeZip((a) => a.append(randomBytes(64 * 1024), { name: "random.bin" }));
    const out = path.join(root, "past-limit.tar.gz");

    await expect(convertZipToTarGz(zip, out, undefined, undefined, () => 2048)).rejects.toMatchObject({
      // The limit is the room its directory asked for, not the upload limit: not named.
      message: "The zip holds more than its directory says; it is refused",
      code: "ZIP_SIZE_MISMATCH",
      limit: undefined,
    });
    expect(await exists(out)).toBe(false);
  });
});

describe("reading a zip's entries", () => {
  /** The SHA-256 of each file in a .tar.gz, by name. */
  async function hashesIn(file: string): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    await new Promise<void>((resolve, reject) => {
      const extract = tar.extract();
      extract.on("entry", (header, stream, next) => {
        const hash = createHash("sha256");
        stream.on("data", (chunk: Buffer) => hash.update(chunk));
        stream.on("end", () => {
          hashes[header.name] = hash.digest("hex");
          next();
        });
      });
      extract.on("finish", resolve);
      extract.on("error", reject);
      createReadStream(file).pipe(createGunzip()).pipe(extract);
    });
    return hashes;
  }

  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  // The zip reader reads an entry in pieces, and the archive takes them more
  // slowly: pieces wait in the reader's stream, the last still waiting when
  // the reader reaches the entry's end. yauzl 3.3.0 marked its stream
  // destroyed there before it ended it; Node 26 then dropped what waited and
  // never ended the stream, and the conversion never settled (a worker that
  // ran it exited without a result).
  it("converts every byte of entries the reader reads in many pieces, stored and deflated", async () => {
    const stored = randomBytes(1024 * 1024 + 12_399);
    const deflated = randomBytes(1024 * 1024 + 4_321);
    const zip = await writeZip((a) => {
      a.append(stored, { name: "world/region/r.0.0.mca", store: true });
      a.append(deflated, { name: "world/region/r.0.1.mca" });
    });
    const out = path.join(root, "many-pieces.tar.gz");

    const paths = await convertZipToTarGz(zip, out);

    expect(paths).toEqual(["world/region/r.0.0.mca", "world/region/r.0.1.mca"]);
    expect(await hashesIn(out)).toEqual({
      "world/region/r.0.0.mca": sha(stored),
      "world/region/r.0.1.mca": sha(deflated),
    });
  }, 15_000);
});

describe("entryName", () => {
  it("keeps ordinary names and refuses names that lead out", () => {
    expect(entryName("world/level.dat")).toBe("world/level.dat");
    expect(entryName("./a//b/")).toBe("a/b");
    for (const bad of ["../x", "/x", "C:\\x", "c:/x", "a\u0000b", "//host/share", "\\\\host\\s"]) {
      expect(entryName(bad)).toBeNull();
    }
  });
});
