import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureFolderInside, openForReplaceInside, replaceFileInside } from "@/host/local/contained-file";
import { turnProxyOff, writeProxySetup } from "@/host/routing/proxy-setup";

// What the host makes in a server's folder as root must belong to the
// server's user, or the game cannot write next to it: Paper crash-loops on a
// config/ that is root's. The owner is given through the open handle, never
// through a name. Here a change of owner is recorded instead of done, so this
// runs as any user; routing-proxy-setup.test.ts checks real owners as root.

const OWNER = { uid: 4242, gid: 4343 };
const ROUTER = "10.213.0.2";
const FILES = {
  paper: "paper-global.yml",
  fabric: "proxy_protocol_support.json",
  neoforge: "haproxycompat-common.toml",
} as const;

let base: string;
let server: string;
/** Every owner given through a handle: to what (by inode), and whom. */
let given: { ino: bigint; uid: number; gid: number }[];
/** The spy on every handle's chown. */
let chownSpy: MockInstance<FileHandle["chown"]>;
let undo: (() => void)[];

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "owner-"));
  server = path.join(base, "server");
  await mkdir(server);
  given = [];
  undo = [];

  const probe = await open(server, "r");
  const handles = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const spy = vi
    .spyOn(handles, "chown")
    .mockImplementation(async function (this: FileHandle, uid: number, gid: number) {
      given.push({ ino: (await this.stat({ bigint: true })).ino, uid, gid });
    });
  chownSpy = spy;
  undo.push(() => spy.mockRestore());
});

afterEach(async () => {
  for (const step of undo.reverse()) step();
  await rm(base, { recursive: true, force: true });
});

/** The owners given to `parts` in the server's folder, in order. */
async function ownersOf(...parts: string[]) {
  const { ino } = await lstat(path.join(server, ...parts), { bigint: true });
  return given.filter((g) => g.ino === ino).map(({ uid, gid }) => ({ uid, gid }));
}

/** This process looks to the host code as if it ran as `uid` until the test ends. */
function pretendUid(uid: number) {
  const had = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "getuid", { value: () => uid, configurable: true, writable: true });
  undo.push(() => {
    if (had) Object.defineProperty(process, "getuid", had);
    else Reflect.deleteProperty(process, "getuid");
  });
}

describe("an owner for what is made in a server's folder", () => {
  it("gives each folder replaceFileInside makes, and the new file, to the owner", async () => {
    await replaceFileInside(server, ["a", "b", "f.txt"], "x", { owner: OWNER });
    expect(await ownersOf("a")).toEqual([OWNER]);
    expect(await ownersOf("a", "b")).toEqual([OWNER]);
    expect(await ownersOf("a", "b", "f.txt")).toEqual([OWNER]);
    expect(await ownersOf()).toEqual([]);
  });

  it("leaves a folder that is there as it is, and a file that is there keeps its owner", async () => {
    await mkdir(path.join(server, "a"));
    await writeFile(path.join(server, "a", "f.txt"), "old");
    const before = await lstat(path.join(server, "a", "f.txt"));
    await replaceFileInside(server, ["a", "f.txt"], "new", { owner: OWNER });
    expect(await ownersOf("a")).toEqual([]);
    expect(await ownersOf("a", "f.txt")).toEqual([{ uid: before.uid, gid: before.gid }]);
  });

  it("gives ensureFolderInside's folders and openForReplaceInside's new file to the owner", async () => {
    await ensureFolderInside(server, ["a", "b"], { owner: OWNER });
    const handle = await openForReplaceInside(server, ["c", "f.txt"], { owner: OWNER });
    await handle.close();
    expect(await ownersOf("a")).toEqual([OWNER]);
    expect(await ownersOf("a", "b")).toEqual([OWNER]);
    expect(await ownersOf("c")).toEqual([OWNER]);
    expect(await ownersOf("c", "f.txt")).toEqual([OWNER]);
  });

  it("gives nothing away without an owner, as before", async () => {
    await replaceFileInside(server, ["a", "f.txt"], "x");
    await ensureFolderInside(server, ["b"]);
    await (await openForReplaceInside(server, ["c", "f.txt"])).close();
    expect(given).toEqual([]);
  });
});

describe("a folder whose change of owner fails", () => {
  // Not one of the refusals (EPERM, EINVAL, ENOSYS, ENOTSUP): the write fails.
  function failChown(before?: () => Promise<void>) {
    chownSpy.mockImplementation(async () => {
      await before?.();
      throw Object.assign(new Error("EIO: i/o error, fchown"), { code: "EIO" });
    });
  }

  it("is removed again: the write leaves no empty folder behind", async () => {
    failChown();
    await expect(ensureFolderInside(server, ["a", "b"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    await expect(replaceFileInside(server, ["c", "f.txt"], "x", { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    await expect(openForReplaceInside(server, ["d", "f.txt"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(server)).toEqual([]);
  });

  it("is removed below a folder that was there, which stays", async () => {
    await mkdir(path.join(server, "a"));
    failChown();
    await expect(ensureFolderInside(server, ["a", "b"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(server)).toEqual(["a"]);
    expect(await readdir(path.join(server, "a"))).toEqual([]);
  });

  it("is kept when something was put into it meanwhile: nothing is lost", async () => {
    failChown(() => writeFile(path.join(server, "a", "late.txt"), "late"));
    await expect(ensureFolderInside(server, ["a"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(path.join(server, "a"))).toEqual(["late.txt"]);
  });

  /** The change of owner fails from the `nth` one of a write on (counted from 1). */
  function failChownFrom(nth: number, before?: () => Promise<void>) {
    let calls = 0;
    chownSpy.mockImplementation(async () => {
      calls += 1;
      if (calls < nth) return;
      await before?.();
      throw Object.assign(new Error("EIO: i/o error, fchown"), { code: "EIO" });
    });
  }

  it("is removed with the folders the same write made above it", async () => {
    // "a" is given, "b" is not: neither stays.
    failChownFrom(2);
    await expect(ensureFolderInside(server, ["a", "b"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    failChownFrom(3);
    await expect(ensureFolderInside(server, ["c", "d", "e"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    failChownFrom(2);
    await expect(replaceFileInside(server, ["f", "g", "f.txt"], "x", { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    failChownFrom(2);
    await expect(openForReplaceInside(server, ["h", "i", "f.txt"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(server)).toEqual([]);
  });

  it("is removed with the folders the same write made, when the new file's change of owner fails", async () => {
    // Both folders are given; the file is not.
    failChownFrom(3);
    await expect(replaceFileInside(server, ["a", "b", "f.txt"], "x", { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    failChownFrom(3);
    await expect(openForReplaceInside(server, ["c", "d", "f.txt"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(server)).toEqual([]);
  });

  it("leaves a folder that was there, and one the write made that got something meanwhile", async () => {
    await mkdir(path.join(server, "a"));
    // "a" is there; "b" and "c" are made; "c" fails, after something was put into "b".
    failChownFrom(2, () => writeFile(path.join(server, "a", "b", "late.txt"), "late"));
    await expect(ensureFolderInside(server, ["a", "b", "c"], { owner: OWNER })).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(server)).toEqual(["a"]);
    expect(await readdir(path.join(server, "a"))).toEqual(["b"]);
    expect(await readdir(path.join(server, "a", "b"))).toEqual(["late.txt"]);
  });
});

describe("the PROXY files of a host that runs as root", () => {
  it.each(["paper", "fabric", "neoforge"] as const)(
    "gives config/ and the %s file to the server folder's owner",
    async (kind) => {
      pretendUid(0);
      const folder = await lstat(server);
      await writeProxySetup(server, kind, ROUTER);
      const owner = { uid: folder.uid, gid: folder.gid };
      expect(await ownersOf("config")).toEqual([owner]);
      expect(await ownersOf("config", FILES[kind])).toEqual([owner]);
    },
  );

  it("leaves a config/ and a file that are there with their owners when the switch goes on and off", async () => {
    pretendUid(0);
    await mkdir(path.join(server, "config"));
    await writeFile(path.join(server, "config", FILES.paper), "other: 1\n");
    const before = await lstat(path.join(server, "config", FILES.paper));
    const kept = { uid: before.uid, gid: before.gid };
    for (const step of [() => writeProxySetup(server, "paper", ROUTER), () => turnProxyOff(server, "paper")]) {
      given = [];
      await step();
      expect(await ownersOf("config")).toEqual([]);
      // Each step writes a new file that takes the name: it gets the owner of the one before.
      expect(await ownersOf("config", FILES.paper)).toEqual([kept]);
    }
  });

  it("gives nothing away when the host does not run as root", async () => {
    pretendUid(1000);
    for (const kind of ["paper", "fabric", "neoforge"] as const) await writeProxySetup(server, kind, ROUTER);
    expect(given).toEqual([]);
  });
});
