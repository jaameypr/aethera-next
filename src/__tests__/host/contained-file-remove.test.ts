import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";

// Removing a name in a server's folder removes that one name: a link as the
// link it is, a file, or a folder emptied through its own open handle. It is
// never done by fs.rm(), whose check that a name is no folder and whose
// removal are two steps by path, so a name swapped in between (a plugin can
// swap a link and a folder) would have rm() empty the folder behind it.
//
// On Linux the folders are named through their handles; run there too.

const fs = vi.hoisted(() => ({
  rmCalls: [] as string[],
  /** Names that lstat reports as a link once, whatever they are. */
  looksLikeLink: new Set<string>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = (async (...args: Parameters<typeof real.lstat>) => {
    const stats = await real.lstat(...args);
    const name = path.basename(String(args[0]));
    if (!fs.looksLikeLink.delete(name)) return stats;
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
      isSymbolicLink: () => true,
      isDirectory: () => false,
      isFile: () => false,
    });
  }) as typeof real.lstat;
  const rm = async (...args: Parameters<typeof real.rm>) => {
    fs.rmCalls.push(String(args[0]));
    return real.rm(...args);
  };
  return { ...real, lstat, rm, default: { ...real, lstat, rm } };
});

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile, lstat } from "node:fs/promises";
import {
  ensureFolderInside,
  openForReplaceInside,
  removeInside,
  replaceFileInside,
} from "@/host/local/contained-file";

let root: string;
let outside: string;
let server: string;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-remove-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  counter++;
  server = path.join(root, `server-${counter}`);
  outside = path.join(root, `outside-${counter}`);
  await mkdir(path.join(server, "world", "region"), { recursive: true });
  await writeFile(path.join(server, "world", "level.dat"), "level");
  await writeFile(path.join(server, "world", "region", "r.0.0.mca"), "region");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "secret.txt"), "not the server's");
  fs.rmCalls.length = 0;
  fs.looksLikeLink.clear();
});

const outsideIntact = async () => {
  expect(await readdir(outside)).toEqual(["secret.txt"]);
  expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("not the server's");
};

describe("removing a name in a server's folder", () => {
  it("removes a link to a folder outside as the link it is", async () => {
    await symlink(outside, path.join(server, "linked"), "dir");

    expect(await removeInside(server, ["linked"])).toBe(true);

    expect(await readdir(server)).toEqual(["world"]);
    await outsideIntact();
    expect(fs.rmCalls).toEqual([]);
  });

  it("removes a folder with all that is in it through its handle", async () => {
    expect(await removeInside(server, ["world"])).toBe(true);

    expect(await readdir(server)).toEqual([]);
    expect(fs.rmCalls).toEqual([]);
  });

  it("removes a folder that looked like a link a moment before, through its handle", async () => {
    fs.looksLikeLink.add("world");

    expect(await removeInside(server, ["world"])).toBe(true);

    expect(await readdir(server)).toEqual([]);
    expect(fs.rmCalls).toEqual([]);
  });

  it("removes the whole server folder through its handle", async () => {
    await symlink(outside, path.join(server, "world", "linked"), "dir");

    expect(await removeInside(server, [])).toBe(true);

    await expect(lstat(server)).rejects.toMatchObject({ code: "ENOENT" });
    await outsideIntact();
    expect(fs.rmCalls).toEqual([]);
  });
});

describe("what a write that was killed left beside its file", () => {
  const OLD = new Date(Date.now() - 24 * 60 * 60_000);
  /** A file of the name a write gives its new content, left `when`. */
  async function left(name: string, when = OLD, folder = server) {
    await writeFile(path.join(folder, name), "half");
    await utimes(path.join(folder, name), when, when);
    return name;
  }

  it("is removed by the next write into that folder", async () => {
    const world = path.join(server, "world");
    await left(".aethera-0123456789ab.tmp", OLD, world);
    await left(".aethera-ba9876543210.tmp", OLD, world);
    const elsewhere = await left(".aethera-0123456789ab.tmp");

    await replaceFileInside(server, ["world", "notes.txt"], "new");

    expect((await readdir(world)).sort()).toEqual(["level.dat", "notes.txt", "region"]);
    expect(await readFile(path.join(world, "notes.txt"), "utf8")).toBe("new");
    // Only the folder that is written to is looked through.
    expect((await readdir(server)).sort()).toEqual([elsewhere, "world"]);
  });

  it("stays while a write may still be at it, and so does every file of another name", async () => {
    const kept = [
      await left(".aethera-aaaaaaaaaaaa.tmp", new Date(Date.now() - 60 * 60_000)),
      // Not the panel's names.
      await left(".aethera-0123456789AB.tmp"),
      await left(".aethera-0123.tmp"),
      await left(".aethera-0123456789ab.tmp.bak"),
      await left("x.aethera-0123456789ab.tmp"),
    ];

    await replaceFileInside(server, ["notes.txt"], "new");

    expect((await readdir(server)).sort()).toEqual([...kept, "notes.txt", "world"].sort());
  });

  it("is never a link or a folder of that name, nor what is behind one", async () => {
    await symlink(path.join(outside, "secret.txt"), path.join(server, ".aethera-0123456789ab.tmp"), "file");
    await utimes(path.join(outside, "secret.txt"), OLD, OLD);
    await symlink(outside, path.join(server, ".aethera-1123456789ab.tmp"), "dir");
    const folder = path.join(server, ".aethera-2123456789ab.tmp");
    await mkdir(folder);
    await writeFile(path.join(folder, "a.txt"), "a");
    await utimes(folder, OLD, OLD);

    await replaceFileInside(server, ["notes.txt"], "new");

    expect((await readdir(server)).sort()).toEqual([
      ".aethera-0123456789ab.tmp",
      ".aethera-1123456789ab.tmp",
      ".aethera-2123456789ab.tmp",
      "notes.txt",
      "world",
    ]);
    expect(await readdir(folder)).toEqual(["a.txt"]);
    await outsideIntact();
    expect(fs.rmCalls).toEqual([]);
  });
});

describe("making way for a file or a folder", () => {
  it("replaces a link in place of a file without touching what it points to", async () => {
    await symlink(path.join(outside, "secret.txt"), path.join(server, "server.properties"), "file");

    const handle = await openForReplaceInside(server, ["server.properties"], { replaceLinks: true });
    await handle.writeFile("motd=Hi");
    await handle.close();

    expect((await lstat(path.join(server, "server.properties"))).isFile()).toBe(true);
    expect(await readFile(path.join(server, "server.properties"), "utf8")).toBe("motd=Hi");
    await outsideIntact();
    expect(fs.rmCalls).toEqual([]);
  });

  it("replaces a link on the way with a folder without touching what it points to", async () => {
    await symlink(outside, path.join(server, "plugins"), "dir");

    await ensureFolderInside(server, ["plugins", "x"], { replaceLinks: true });

    expect((await lstat(path.join(server, "plugins"))).isDirectory()).toBe(true);
    expect(await readdir(path.join(server, "plugins"))).toEqual(["x"]);
    await outsideIntact();
    expect(fs.rmCalls).toEqual([]);
  });
});
