import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pack as tarPack, type Headers } from "tar-stream";
import { holdFolderInside, type HeldFolder } from "@/host/local/contained-file";
import { entryHeader, NO_SINK, packFolder, readTar, unpackInto } from "@/host/cloudnet/files/tar";
import { gathered, pieces } from "./cloudnet-files-stand";

// The archive of a static service, made and read by the runner's own code.
// What is unpacked may be anything: a restore makes plain files and real
// folders inside its own folder, and refuses the whole archive otherwise.

let base: string;
const LIMITS = { entries: 1000, bytes: 10_000_000 };

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "aethera-tar-"));
  await mkdir(path.join(base, "from"));
  await mkdir(path.join(base, "to"));
});
afterEach(() => rm(base, { recursive: true, force: true }));

const held = async (name: string): Promise<HeldFolder> => (await holdFolderInside(base, [name]))!;

async function packed(limits = LIMITS): Promise<Buffer> {
  const folder = await held("from");
  try {
    return await gathered(packFolder(folder, limits, () => false));
  } finally {
    await folder.close();
  }
}

async function unpacked(tar: Buffer, limits = LIMITS) {
  const folder = await held("to");
  try {
    return await unpackInto(folder, pieces(tar), limits);
  } finally {
    await folder.close();
  }
}

/** An archive another program made, with whatever is in it. */
async function foreign(...entries: [Headers, string?][]): Promise<Buffer> {
  const pack = tarPack();
  for (const [header, body] of entries) pack.entry(header, body ?? "");
  pack.finalize();
  return gathered(pack);
}

describe("an archive of a folder", () => {
  it("brings back what was in it: names, bytes, times, empty folders", async () => {
    const long = `${"x".repeat(120)}.yml`;
    await mkdir(path.join(base, "from", "wörld", "leer"), { recursive: true });
    await writeFile(path.join(base, "from", "wörld", "level.dat"), Buffer.alloc(1000, 7));
    await writeFile(path.join(base, "from", "wörld", long), "long");
    await writeFile(path.join(base, "from", "empty"), "");
    await writeFile(path.join(base, "from", "block"), Buffer.alloc(512, 1));
    const sum = await unpacked(await packed());
    expect(sum).toEqual({ entries: 6, bytes: 1516 });
    const to = path.join(base, "to");
    expect((await readdir(to, { recursive: true })).map((one) => one.replaceAll("\\", "/")).sort()).toEqual(
      ["block", "empty", "wörld", "wörld/leer", "wörld/level.dat", `wörld/${long}`].sort(),
    );
    expect((await readFile(path.join(to, "wörld", "level.dat"))).equals(Buffer.alloc(1000, 7))).toBe(true);
    expect(await readFile(path.join(to, "wörld", long), "utf-8")).toBe("long");
    const [a, b] = await Promise.all(["from", "to"].map((dir) => stat(path.join(base, dir, "block"))));
    expect(Math.floor(b.mtimeMs / 1000)).toBe(Math.floor(a.mtimeMs / 1000));
  });

  it("says how many files got shorter while they were read, apart from what is not in it", async () => {
    const file = path.join(base, "from", "latest.log");
    await writeFile(file, Buffer.alloc(1_000_000, 7));
    const folder = await held("from");
    try {
      const made = packFolder(folder, LIMITS, () => false);
      const parts: Buffer[] = [];
      for (;;) {
        const { done, value } = await made.next();
        if (done) {
          expect(value).toEqual({ entries: 1, bytes: 1_000_000, skipped: 0, cut: 1 });
          break;
        }
        // Its header is out: the server starts its log anew.
        if (!parts.length) await truncate(file, 10);
        parts.push(value);
      }
      // Still an archive that can be read to its end.
      expect(await unpacked(Buffer.concat(parts))).toEqual({ entries: 1, bytes: 1_000_000 });
    } finally {
      await folder.close();
    }
  });

  it("is one any tar reads", async () => {
    await mkdir(path.join(base, "from", "plugins"));
    await writeFile(path.join(base, "from", "plugins", `${"ö".repeat(60)}.yml`), "a: 1");
    await writeFile(path.join(base, "a.tar"), await packed());
    const res = spawnSync("tar", ["-xf", "a.tar", "-C", "to"], { cwd: base });
    if (res.error) return; // no tar on this machine
    expect(String(res.stderr)).toBe("");
    expect(await readdir(path.join(base, "to", "plugins"))).toHaveLength(1);
  });

  it("names a file of more than 8 GiB by its whole size", () => {
    const header = entryHeader({ path: ["big"], kind: "file", size: 9 * 1024 ** 3, mode: 0o644, mtime: 1 });
    expect(header.toString("latin1")).toContain(`size=${9 * 1024 ** 3}\n`);
  });

  it("ends at its limits, in files and in bytes", async () => {
    await writeFile(path.join(base, "from", "a"), Buffer.alloc(100));
    await writeFile(path.join(base, "from", "b"), Buffer.alloc(100));
    await expect(packed({ entries: 1, bytes: 1000 })).rejects.toMatchObject({ code: "TOO_LARGE" });
    await expect(packed({ entries: 10, bytes: 150 })).rejects.toMatchObject({ code: "TOO_LARGE" });
    const tar = await packed();
    await expect(unpacked(tar, { entries: 1, bytes: 1000 })).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("is refused above its bytes before they are written", async () => {
    await writeFile(path.join(base, "from", "a"), Buffer.alloc(100_000));
    const tar = await packed();
    await expect(unpacked(tar, { entries: 10, bytes: 99_999 })).rejects.toMatchObject({ code: "REFUSED" });
    expect(await readdir(path.join(base, "to"))).toEqual([]);
  });
});

describe("an archive with something else in it", () => {
  it.each<[string, [Headers, string?][]]>([
    ["a link out", [[{ name: "evil", type: "symlink", linkname: "/etc" }]]],
    ["a hard link", [[{ name: "evil", type: "link", linkname: "/etc/passwd" }]]],
    ["a device", [[{ name: "evil", type: "block-device", devmajor: 8, devminor: 0 }]]],
    ["a pipe", [[{ name: "evil", type: "fifo" }]]],
    ["a path that goes up", [[{ name: "../evil.txt" }, "x"]]],
    ["a path that goes up further in", [[{ name: "a/", type: "directory" }], [{ name: "a/../../evil.txt" }, "x"]]],
    ["an absolute path", [[{ name: "/tmp/evil.txt" }, "x"]]],
    ["a path with an empty part", [[{ name: "a/", type: "directory" }], [{ name: "a//b" }, "x"]]],
    ["CloudNet's own folder", [[{ name: ".wrapper/", type: "directory" }]]],
    ["a file before its folder", [[{ name: "a/b" }, "x"]]],
    ["the same file twice", [[{ name: "a" }, "x"], [{ name: "a" }, "y"]]],
    ["a file in place of a folder", [[{ name: "a" }, "x"], [{ name: "a/", type: "directory" }]]],
    ["a header nobody asked for", [[{ name: "a", pax: { "SCHILY.xattr.user.x": "1" } } as Headers, "x"]]],
  ])("is refused: %s", async (_what, entries) => {
    await expect(unpacked(await foreign(...entries))).rejects.toMatchObject({ code: "REFUSED" });
    expect((await readdir(base)).sort()).toEqual(["from", "to"]);
  });

  it("is refused when it is cut short, has more behind its end, or is no tar", async () => {
    await writeFile(path.join(base, "from", "a"), "abc");
    const tar = await packed();
    await expect(readTar(pieces(tar.subarray(0, 700)), LIMITS, NO_SINK)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(readTar(pieces(tar.subarray(0, tar.byteLength - 512)), LIMITS, NO_SINK)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(readTar(pieces(tar, "x"), LIMITS, NO_SINK)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(readTar(pieces(Buffer.alloc(2048, 65)), LIMITS, NO_SINK)).rejects.toMatchObject({ code: "REFUSED" });
    const changed = Buffer.from(tar);
    changed[0] ^= 1;
    await expect(readTar(pieces(changed), LIMITS, NO_SINK)).rejects.toMatchObject({ code: "REFUSED" });
    expect(await readTar(pieces(tar), LIMITS, NO_SINK)).toEqual({ entries: 1, bytes: 3 });
  });

  it("is read the same in whatever pieces it comes", async () => {
    await mkdir(path.join(base, "from", "ä"));
    await writeFile(path.join(base, "from", "ä", "a"), Buffer.alloc(700, 3));
    const tar = await packed();
    const bytes = Array.from(tar, (byte) => Buffer.from([byte]));
    expect(await readTar(pieces(...bytes), LIMITS, NO_SINK)).toEqual({ entries: 2, bytes: 700 });
  });
});
