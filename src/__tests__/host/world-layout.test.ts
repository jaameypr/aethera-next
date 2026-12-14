import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import archiver from "archiver";
import yauzl from "yauzl";
import { convertWorldZip, worldLayout } from "../../host/local/backup-archives";

// A world zip is laid out as the server's world folders: the world is found
// where its level.dat is, and only what belongs to it is kept.

/** What `worldLayout(names)` makes of each name (null: left out). */
function mapped(names: string[]): Record<string, string | null> | null {
  const layout = worldLayout(names);
  if (!layout) return null;
  return Object.fromEntries(names.map((name) => [name, layout(name)]));
}

describe("the world layout of a zip", () => {
  it("takes a level.dat at the root as a single-player save: all of it goes into world/", () => {
    expect(
      mapped(["level.dat", "region", "region/r.0.0.mca", "DIM-1/region/r.0.0.mca", "DIM1/region/r.0.0.mca"]),
    ).toEqual({
      "level.dat": "world/level.dat",
      region: "world/region",
      "region/r.0.0.mca": "world/region/r.0.0.mca",
      "DIM-1/region/r.0.0.mca": "world/DIM-1/region/r.0.0.mca",
      "DIM1/region/r.0.0.mca": "world/DIM1/region/r.0.0.mca",
    });
  });

  it("takes a save in one top folder as the world, and leaves the rest out", () => {
    expect(
      mapped([
        "My World",
        "My World/level.dat",
        "My World/region/r.0.0.mca",
        "My World/DIM-1/region/r.-1.0.mca",
        "readme.txt",
        "Other/notes.txt",
      ]),
    ).toEqual({
      "My World": null,
      "My World/level.dat": "world/level.dat",
      "My World/region/r.0.0.mca": "world/region/r.0.0.mca",
      "My World/DIM-1/region/r.-1.0.mca": "world/DIM-1/region/r.-1.0.mca",
      "readme.txt": null,
      "Other/notes.txt": null,
    });
  });

  it("keeps a server's world/, world_nether/ and world_the_end/ as they are, and leaves plugins/ out", () => {
    expect(
      mapped([
        "world/level.dat",
        "world/region/r.0.0.mca",
        "world_nether/DIM-1/region/r.0.0.mca",
        "world_the_end/DIM1/region/r.0.0.mca",
        "plugins/Essentials.jar",
        "server.properties",
        "worldedit/config.yml",
        "worlds/level.dat_old",
        "world/__MACOSX/._r",
      ]),
    ).toEqual({
      "world/level.dat": "world/level.dat",
      "world/region/r.0.0.mca": "world/region/r.0.0.mca",
      "world_nether/DIM-1/region/r.0.0.mca": "world_nether/DIM-1/region/r.0.0.mca",
      "world_the_end/DIM1/region/r.0.0.mca": "world_the_end/DIM1/region/r.0.0.mca",
      "plugins/Essentials.jar": null,
      "server.properties": null,
      "worldedit/config.yml": null,
      "worlds/level.dat_old": null,
      "world/__MACOSX/._r": null,
    });
  });

  it("keeps a server's world folders inside one top folder, without that folder", () => {
    expect(
      mapped([
        "server/world/level.dat",
        "server/world/region/r.0.0.mca",
        "server/world_nether/DIM-1/region/r.0.0.mca",
        "server/world_the_end/DIM1/region/r.0.0.mca",
        "server/plugins/Essentials.jar",
        "server/server.properties",
        "other/world_nether/DIM-1/region/r.0.0.mca",
      ]),
    ).toEqual({
      "server/world/level.dat": "world/level.dat",
      "server/world/region/r.0.0.mca": "world/region/r.0.0.mca",
      "server/world_nether/DIM-1/region/r.0.0.mca": "world_nether/DIM-1/region/r.0.0.mca",
      "server/world_the_end/DIM1/region/r.0.0.mca": "world_the_end/DIM1/region/r.0.0.mca",
      "server/plugins/Essentials.jar": null,
      "server/server.properties": null,
      "other/world_nether/DIM-1/region/r.0.0.mca": null,
    });
  });

  it("leaves __MACOSX/ out, also when the save is at the root", () => {
    expect(
      mapped(["My World/level.dat", "__MACOSX/My World/._level.dat", "__MACOSX/My World/level.dat"]),
    ).toEqual({
      "My World/level.dat": "world/level.dat",
      "__MACOSX/My World/._level.dat": null,
      "__MACOSX/My World/level.dat": null,
    });
    expect(mapped(["level.dat", "__MACOSX/._level.dat", "__MACOSX/level.dat"])).toEqual({
      "level.dat": "world/level.dat",
      "__MACOSX/._level.dat": null,
      "__MACOSX/level.dat": null,
    });
  });

  it("finds no world when the only level.dat is in __MACOSX/", () => {
    expect(worldLayout(["__MACOSX/level.dat", "__MACOSX/My World/level.dat", "notes.txt"])).toBeNull();
    expect(worldLayout(["save/__MACOSX/level.dat", "save/region/r.0.0.mca"])).toBeNull();
  });

  it("takes the save with the shallower level.dat when there are two", () => {
    expect(
      mapped(["saves/Deep/level.dat", "saves/Deep/region/r.0.0.mca", "Top/level.dat", "Top/region/r.0.0.mca"]),
    ).toEqual({
      "saves/Deep/level.dat": null,
      "saves/Deep/region/r.0.0.mca": null,
      "Top/level.dat": "world/level.dat",
      "Top/region/r.0.0.mca": "world/region/r.0.0.mca",
    });
  });

  it("takes a server's world/ over a deeper save elsewhere", () => {
    expect(
      mapped(["world/level.dat", "world/region/r.0.0.mca", "backups/Old/level.dat", "backups/Old/region/r.0.0.mca"]),
    ).toEqual({
      "world/level.dat": "world/level.dat",
      "world/region/r.0.0.mca": "world/region/r.0.0.mca",
      "backups/Old/level.dat": null,
      "backups/Old/region/r.0.0.mca": null,
    });
  });

  it("takes the first in sort order of two saves equally deep", () => {
    expect(mapped(["b/level.dat", "b/x", "a/level.dat", "a/x"])).toEqual({
      "b/level.dat": null,
      "b/x": null,
      "a/level.dat": "world/level.dat",
      "a/x": "world/x",
    });
    // A save beside world/: "a-save" sorts before "world".
    expect(mapped(["world/level.dat", "world/r", "a-save/level.dat", "a-save/r"])).toEqual({
      "world/level.dat": null,
      "world/r": null,
      "a-save/level.dat": "world/level.dat",
      "a-save/r": "world/r",
    });
  });

  it("takes a level.dat at the root over a world/ beside it: the root is the save, world/ a folder in it", () => {
    expect(
      mapped(["level.dat", "region/r.0.0.mca", "world/level.dat", "world/region/r.0.0.mca", "__MACOSX/._level.dat"]),
    ).toEqual({
      "level.dat": "world/level.dat",
      "region/r.0.0.mca": "world/region/r.0.0.mca",
      "world/level.dat": "world/world/level.dat",
      "world/region/r.0.0.mca": "world/world/region/r.0.0.mca",
      "__MACOSX/._level.dat": null,
    });
  });

  it("takes a level.dat that is only deep down: that folder is the world", () => {
    expect(mapped(["a/b/c/level.dat", "a/b/c/region/r.0.0.mca", "a/b/other.txt", "a/readme.txt"])).toEqual({
      "a/b/c/level.dat": "world/level.dat",
      "a/b/c/region/r.0.0.mca": "world/region/r.0.0.mca",
      "a/b/other.txt": null,
      "a/readme.txt": null,
    });
  });

  it("finds no world without a level.dat", () => {
    expect(worldLayout([])).toBeNull();
    expect(
      worldLayout(["region/r.0.0.mca", "level.dat_old", "save/level.dat.bak", "save/._level.dat", "xlevel.dat"]),
    ).toBeNull();
  });

  it("goes by names exactly as they are written: World/ is a save, not a server's world/", () => {
    // Names that differ only in case are different names; on a file system
    // that does not tell them apart they would be one folder. Only one of
    // the two is ever taken, so no world is made of a mix of both.
    expect(mapped(["World/level.dat", "World/r", "World_nether/DIM-1/r"])).toEqual({
      "World/level.dat": "world/level.dat",
      "World/r": "world/r",
      "World_nether/DIM-1/r": null,
    });
    expect(mapped(["world/level.dat", "world/r", "World/level.dat", "World/r"])).toEqual({
      "world/level.dat": null,
      "world/r": null,
      "World/level.dat": "world/level.dat",
      "World/r": "world/r",
    });
    expect(worldLayout(["LEVEL.DAT", "save/Level.dat"])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Converting a world zip
// ---------------------------------------------------------------------------

let root: string;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-world-layout-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function writeZip(build: (archive: archiver.Archiver) => void): Promise<string> {
  const file = path.join(root, `z${++counter}.zip`);
  const archive = archiver("zip");
  const done = pipeline(archive, createWriteStream(file));
  build(archive);
  await archive.finalize();
  await done;
  return file;
}

/** Replaces, in the zip's bytes, every `from` by `to` (of the same length). */
async function renameInZip(file: string, from: string, to: string): Promise<void> {
  expect(to.length).toBe(from.length);
  const bytes = await readFile(file);
  const needle = Buffer.from(from);
  let found = 0;
  for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + 1)) {
    Buffer.from(to).copy(bytes, at);
    found++;
  }
  expect(found).toBe(2); // the entry's own header and the central directory
  await writeFile(file, bytes);
}

/** The names and contents of the entries of a .tar.gz, and each entry's type. */
async function readTarGz(file: string): Promise<{ files: Record<string, string>; types: string[] }> {
  const files: Record<string, string> = {};
  const types: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      types.push(String(header.type));
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        files[header.name] = Buffer.concat(chunks).toString("utf-8");
        next();
      });
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(file).pipe(createGunzip()).pipe(extract);
  });
  return { files, types };
}

const NO_WORLD = "The zip holds no Minecraft world (no level.dat)";

const exists = (file: string) =>
  readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)));

describe("converting a world zip", () => {
  it("writes the world as the server's world folders", async () => {
    const zip = await writeZip((a) => {
      a.append("level", { name: "My World/level.dat" });
      a.append("region", { name: "My World/region/r.0.0.mca" });
      a.append("mac", { name: "__MACOSX/My World/._level.dat" });
      a.append("readme", { name: "readme.txt" });
    });
    const out = path.join(root, "world.tar.gz");

    const { names, unpacked } = await convertWorldZip(zip, out);

    expect(names).toEqual(["world/level.dat", "world/region/r.0.0.mca"]);
    // What the world unpacks to: the entries it keeps, not the readme or __MACOSX/.
    expect(unpacked).toBe("level".length + "region".length);
    const { files, types } = await readTarGz(out);
    expect(files).toEqual({ "world/level.dat": "level", "world/region/r.0.0.mca": "region" });
    expect(types).toEqual(["file", "file"]);
  });

  it.each([
    ["no level.dat at all", (a: archiver.Archiver) => a.append("r", { name: "region/r.0.0.mca" })],
    ["its only level.dat in __MACOSX/", (a: archiver.Archiver) => a.append("l", { name: "__MACOSX/level.dat" })],
    ["a folder named level.dat", (a: archiver.Archiver) => a.append("", { name: "save/level.dat/" })],
    ["a link named level.dat", (a: archiver.Archiver) => a.symlink("save/level.dat", "/etc/passwd")],
  ])("fails for a zip with %s, and leaves nothing behind", async (_what, build) => {
    const zip = await writeZip((a) => {
      a.append("r", { name: "save/region/r.0.0.mca" });
      build(a);
    });
    const out = path.join(root, `none-${counter}.tar.gz`);

    await expect(convertWorldZip(zip, out)).rejects.toThrow(NO_WORLD);
    expect(await exists(out)).toBe(false);
  });

  it("leaves a link out of the world", async () => {
    const zip = await writeZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.symlink("world/region", "/etc");
      a.symlink("world/secret", "../../outside.txt");
    });
    const out = path.join(root, "links.tar.gz");

    await convertWorldZip(zip, out);

    const { files, types } = await readTarGz(out);
    expect(files).toEqual({ "world/level.dat": "level" });
    expect(types).toEqual(["file"]);
  });

  it("fails for a zip with an entry that leads out, and leaves nothing behind", async () => {
    const zip = await writeZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.append("evil", { name: "qq/x" });
    });
    await renameInZip(zip, "qq/x", "../x");
    const out = path.join(root, "dots.tar.gz");

    await expect(convertWorldZip(zip, out)).rejects.toThrow(/\.\.\/x/);
    expect(await exists(out)).toBe(false);
    expect(await exists(path.join(path.dirname(root), "x"))).toBe(false);
  });

  it("writes only a new file: what is there already is left as it is", async () => {
    const zip = await writeZip((a) => a.append("level", { name: "level.dat" }));
    const out = path.join(root, "taken.tar.gz");
    await writeFile(out, "someone else's");

    await expect(convertWorldZip(zip, out)).rejects.toThrow();
    expect(await readFile(out, "utf-8")).toBe("someone else's");
  });

  it("asks for room for what the world unpacks to, not for the zip, before anything is written", async () => {
    const zip = await writeZip((a) => {
      a.append("z".repeat(100_000), { name: "save/level.dat" });
      a.append("r".repeat(50_000), { name: "save/region/r.0.0.mca" });
      a.append("x".repeat(400_000), { name: "other/big.bin" });
    });
    const asked: number[] = [];
    const out = path.join(root, "room.tar.gz");

    const { unpacked } = await convertWorldZip(zip, out, undefined, async (bytes) => {
      asked.push(bytes);
      expect(await exists(out)).toBe(false);
    });

    expect(unpacked).toBe(150_000);
    expect(asked).toHaveLength(1);
    // The world, a header for each of its two entries, and room for what gzip adds; not other/.
    expect(asked[0]).toBeGreaterThanOrEqual(150_000 + 2 * 1024);
    expect(asked[0]).toBeLessThan(400_000);
  });

  it("writes nothing when there is no room for the world", async () => {
    const zip = await writeZip((a) => a.append("level", { name: "level.dat" }));
    const out = path.join(root, "no-room.tar.gz");

    await expect(
      convertWorldZip(zip, out, undefined, async () => {
        throw new Error("Not enough free space");
      }),
    ).rejects.toThrow("Not enough free space");
    expect(await exists(out)).toBe(false);
  });

  it("refuses, before anything is written, a world that unpacks to far more than its zip", async () => {
    // 80 MiB of zeros deflate to well under a MiB: more than four times the zip and 64 MiB.
    const zip = await writeZip((a) => {
      a.append("level", { name: "level.dat" });
      a.append(Buffer.alloc(80 * 1024 * 1024), { name: "region/r.0.0.mca" });
    });
    const out = path.join(root, "bomb.tar.gz");
    let asked = false;

    const failure = await convertWorldZip(zip, out, undefined, async () => {
      asked = true;
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("The world unpacks to far more than its zip; it is refused");
    expect(failure).toMatchObject({ code: "WORLD_RATIO" });
    expect(asked).toBe(false);
    expect(await exists(out)).toBe(false);
  });

  it("takes a world that unpacks to four times its zip and 64 MiB", async () => {
    const zip = await writeZip((a) => {
      a.append("level", { name: "level.dat" });
      a.append(Buffer.alloc(60 * 1024 * 1024), { name: "region/r.0.0.mca" });
    });
    const out = path.join(root, "near-limit.tar.gz");

    const { unpacked } = await convertWorldZip(zip, out);

    expect(unpacked).toBe(5 + 60 * 1024 * 1024);
  });

  it("names a zip without a world as such", async () => {
    const zip = await writeZip((a) => a.append("r", { name: "region/r.0.0.mca" }));

    await expect(convertWorldZip(zip, path.join(root, "nameless.tar.gz"))).rejects.toMatchObject({
      message: NO_WORLD,
      code: "NO_WORLD",
    });
  });

  it("reads the zip it was laid out by and no other: it is opened once, so a zip that changes after is never read", async () => {
    const zip = await writeZip((a) => {
      a.append("level", { name: "save/level.dat" });
      a.append("region", { name: "save/region/r.0.0.mca" });
    });
    const changed = await writeZip((a) => {
      a.append("level", { name: "save/level.dat_old" });
      a.append("region", { name: "save/region/r.0.0.mca" });
    });
    // The first open finds the level.dat; every open after it would find the other zip.
    const open = yauzl.open.bind(yauzl);
    let reads = 0;
    vi.spyOn(yauzl, "open").mockImplementation(((file: string, options: yauzl.Options, callback: never) =>
      open(reads++ === 0 ? file : changed, options, callback)) as typeof yauzl.open);
    const out = path.join(root, "changed.tar.gz");

    try {
      expect(await convertWorldZip(zip, out)).toEqual({
        names: ["world/level.dat", "world/region/r.0.0.mca"],
        unpacked: 11,
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(reads).toBe(1);
  });

  it("removes what it wrote when the conversion fails part way", async () => {
    const zip = await writeZip((a) => {
      a.append("level", { name: "world/level.dat" });
      a.append("z".repeat(500), { name: "world/region/r.0.0.mca" });
    });
    // The second entry's record says it is smaller than it is.
    const bytes = await readFile(zip);
    const at = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(10, at + 24);
    await writeFile(zip, bytes);
    const out = path.join(root, "broken.tar.gz");

    await expect(convertWorldZip(zip, out)).rejects.toThrow();
    expect(await exists(out)).toBe(false);
  });
});
