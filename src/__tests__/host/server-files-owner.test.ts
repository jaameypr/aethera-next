import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWriteStream } from "node:fs";
import {
  chown,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import tar from "tar-stream";
import { createLocalHost } from "@/host/local";
import { unpackArchive } from "@/host/local/backup-archives";
import { serverOwner } from "@/host/local/contained-file";
import type { Host, ServerRef } from "@/host/types";

// The panel, the node runner and the backup worker run as root; the game runs
// as uid 1000 in itzg's image, and a server's folder is 1000:1000. What the
// host makes in that folder (a plugin's folder, an uploaded region file, a
// folder a restore puts there) must belong to the folder's owner, or the game
// cannot write into it. The owner is given through the open handle, never
// through a name; a file that is there keeps its own. A host that does not
// run as root gives nothing away.

const SERVER: ServerRef = { id: "65f000000000000000000001", projectKey: "proj", identifier: "mc" };

let base: string;
let server: string;
let outside: string;
let host: Host;
let undo: (() => void)[];
let archives = 0;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "server-owner-"));
  const dataDir = path.join(base, "run");
  server = path.join(dataDir, "proj-mc");
  outside = path.join(base, "outside");
  await mkdir(server, { recursive: true });
  await mkdir(outside);
  undo = [];
  const dirOf = (projectKey: string, identifier: string) => path.join(dataDir, `${projectKey}-${identifier}`);
  host = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => dataDir,
      getBackupDir: () => path.join(base, "backup"),
      getUploadDir: () => path.join(base, "upload"),
      getServerDataPath: dirOf,
      resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
      ensureServerDir: async () => {},
      deleteServerDir: async () => {},
      getServerDirSize: async () => 0,
    },
  });
});

afterEach(async () => {
  for (const step of undo.reverse()) step();
  await rm(base, { recursive: true, force: true });
});

/** This process looks to the host code as if it ran as `uid` until the test ends. */
function pretendUid(uid: number) {
  const had = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "getuid", { value: () => uid, configurable: true, writable: true });
  undo.push(() => {
    if (had) Object.defineProperty(process, "getuid", had);
    else Reflect.deleteProperty(process, "getuid");
  });
}

/** The prototype all FileHandles share: a spy on it sees every handle. */
async function handlePrototype(): Promise<FileHandle> {
  const probe = await open(server, "r");
  await probe.close();
  return Object.getPrototypeOf(probe) as FileHandle;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** A .tar.gz in the test's folder with these folders (a trailing slash) and files. */
async function archiveOf(entries: Record<string, string | null>): Promise<string> {
  const file = path.join(base, `restore-${++archives}.tar.gz`);
  const pack = tar.pack();
  const written = pipeline(pack, createGzip(), createWriteStream(file));
  for (const [name, content] of Object.entries(entries)) {
    if (content === null) pack.entry({ name, type: "directory", mode: 0o755 });
    else pack.entry({ name, type: "file", mode: 0o644 }, content);
  }
  pack.finalize();
  await written;
  return file;
}

describe("the server folder's owner", () => {
  it("is the folder's uid and gid for a host that runs as root", async () => {
    pretendUid(0);
    const folder = await lstat(server);
    expect(await serverOwner(server)).toEqual({ uid: folder.uid, gid: folder.gid });
  });

  it("is nobody for a host that does not run as root", async () => {
    pretendUid(1000);
    expect(await serverOwner(server)).toBeUndefined();
  });

  it("is nobody where the folder is missing, or a link stands in its place (it is not looked through)", async () => {
    pretendUid(0);
    expect(await serverOwner(path.join(base, "missing"))).toBeUndefined();
    const link = path.join(base, "link");
    await symlink(outside, link, "dir");
    expect(await serverOwner(link)).toBeUndefined();
  });
});

describe("what the host makes in a server's folder", () => {
  /** Every owner given through a handle: to what (by inode), and whom. */
  let given: { ino: bigint; uid: number; gid: number }[];

  beforeEach(async () => {
    given = [];
    const spy = vi
      .spyOn(await handlePrototype(), "chown")
      .mockImplementation(async function (this: FileHandle, uid: number, gid: number) {
        given.push({ ino: (await this.stat({ bigint: true })).ino, uid, gid });
      });
    undo.push(() => spy.mockRestore());
  });

  /** The owners given to `parts` in the server's folder, in order. */
  async function ownersOf(...parts: string[]) {
    const { ino } = await lstat(path.join(server, ...parts), { bigint: true });
    return given.filter((g) => g.ino === ino).map(({ uid, gid }) => ({ uid, gid }));
  }

  async function folderOwner() {
    const folder = await lstat(server);
    return { uid: folder.uid, gid: folder.gid };
  }

  describe("by a host that runs as root", () => {
    beforeEach(() => pretendUid(0));

    it("the file manager's write: each new folder and the new file", async () => {
      const owner = await folderOwner();
      await host.files.write(SERVER, "plugins/NewPlugin/config.yml", "a: 1\n");
      expect(await ownersOf("plugins")).toEqual([owner]);
      expect(await ownersOf("plugins", "NewPlugin")).toEqual([owner]);
      expect(await ownersOf("plugins", "NewPlugin", "config.yml")).toEqual([owner]);
      // The server's folder itself is not given again.
      expect(await ownersOf()).toEqual([]);
    });

    it("the file manager's upload: an uploaded region file and the folders on its way", async () => {
      const owner = await folderOwner();
      await host.files.upload(SERVER, "world/region/r.0.0.mca", new Uint8Array([1, 2, 3]));
      expect(await ownersOf("world")).toEqual([owner]);
      expect(await ownersOf("world", "region")).toEqual([owner]);
      expect(await ownersOf("world", "region", "r.0.0.mca")).toEqual([owner]);
    });

    it("the hand-over of a streamed (chunked) upload", async () => {
      const owner = await folderOwner();
      await host.files.uploadStream(SERVER, "plugins/Big/data.bin", streamOf("data"));
      expect(await ownersOf("plugins")).toEqual([owner]);
      expect(await ownersOf("plugins", "Big")).toEqual([owner]);
      expect(await ownersOf("plugins", "Big", "data.bin")).toEqual([owner]);
    });

    it("leaves a folder that is there as it is, and a file that is replaced keeps its own owner", async () => {
      await mkdir(path.join(server, "plugins"));
      await writeFile(path.join(server, "plugins", "a.yml"), "old");
      const before = await lstat(path.join(server, "plugins", "a.yml"));
      await host.files.write(SERVER, "plugins/a.yml", "new");
      expect(await ownersOf("plugins")).toEqual([]);
      expect(await ownersOf("plugins", "a.yml")).toEqual([{ uid: before.uid, gid: before.gid }]);
    });

    it("the file manager's move: the folders made on the way, not what is moved", async () => {
      const owner = await folderOwner();
      await writeFile(path.join(server, "a.txt"), "x");
      await host.files.move(SERVER, "a.txt", "newdir/sub/a.txt");
      expect(await ownersOf("newdir")).toEqual([owner]);
      expect(await ownersOf("newdir", "sub")).toEqual([owner]);
      expect(await ownersOf("newdir", "sub", "a.txt")).toEqual([]);
    });

    it("an add-on upload: the add-on folder it makes, and the add-on", async () => {
      const owner = await folderOwner();
      await host.addons.upload(SERVER, "plugins", "New.jar", new Uint8Array([1]));
      expect(await ownersOf("plugins")).toEqual([owner]);
      expect(await ownersOf("plugins", "New.jar")).toEqual([owner]);
    });

    it("an add-on switched off: the .disabled folder it makes, not the add-on", async () => {
      const owner = await folderOwner();
      await mkdir(path.join(server, "mods"));
      await writeFile(path.join(server, "mods", "a.jar"), "x");
      await host.addons.setEnabled(SERVER, "mods", "a.jar", false);
      expect(await ownersOf("mods", ".disabled")).toEqual([owner]);
      expect(await ownersOf("mods", ".disabled", "a.jar")).toEqual([]);
    });

    it("a restore (and a world zip's placement): each folder and file it makes; a file that is there keeps its owner", async () => {
      const owner = await folderOwner();
      await writeFile(path.join(server, "server.properties"), "motd=old\n");
      const archive = await archiveOf({
        "world/": null,
        "world/region/r.0.0.mca": "region",
        "plugins/X/config.yml": "a: 1\n",
        "server.properties": "motd=new\n",
      });
      await unpackArchive(archive, server);
      expect(await ownersOf("world")).toEqual([owner]);
      expect(await ownersOf("world", "region")).toEqual([owner]);
      expect(await ownersOf("world", "region", "r.0.0.mca")).toEqual([owner]);
      expect(await ownersOf("plugins")).toEqual([owner]);
      expect(await ownersOf("plugins", "X")).toEqual([owner]);
      expect(await ownersOf("plugins", "X", "config.yml")).toEqual([owner]);
      expect(await ownersOf("server.properties")).toEqual([]);
      expect(await readFile(path.join(server, "server.properties"), "utf-8")).toBe("motd=new\n");
    });
  });

  it("gives nothing away by a host that does not run as root, as before", async () => {
    pretendUid(1000);
    await writeFile(path.join(server, "a.txt"), "x");
    await host.files.write(SERVER, "plugins/NewPlugin/config.yml", "a: 1\n");
    await host.files.upload(SERVER, "world/region/r.0.0.mca", new Uint8Array([1]));
    await host.files.uploadStream(SERVER, "plugins/Big/data.bin", streamOf("data"));
    await host.files.move(SERVER, "a.txt", "newdir/sub/a.txt");
    await host.addons.upload(SERVER, "mods", "New.jar", new Uint8Array([1]));
    await host.addons.setEnabled(SERVER, "mods", "New.jar", false);
    await unpackArchive(await archiveOf({ "datapacks/": null, "x/y/z.txt": "z" }), server);
    expect(given).toEqual([]);
  });
});

describe("a host that runs as root and may not give what it makes away", () => {
  // CAP_CHOWN dropped, a data folder on root-squashed NFS, a file system
  // without owners: the change of owner is refused. What was written stays,
  // root's, as before the host gave anything away.
  async function refuseChown(code: string) {
    pretendUid(0);
    const spy = vi.spyOn(await handlePrototype(), "chown").mockImplementation(async () => {
      throw Object.assign(new Error(`${code}: chown refused`), { code });
    });
    undo.push(() => spy.mockRestore());
  }

  it.each(["EPERM", "EINVAL", "ENOSYS", "ENOTSUP"])(
    "writes, uploads, moves, adds and restores all the same when the change of owner fails with %s",
    async (code) => {
      await refuseChown(code);
      await writeFile(path.join(server, "a.txt"), "x");
      await host.files.write(SERVER, "plugins/NewPlugin/config.yml", "a: 1\n");
      await host.files.upload(SERVER, "world/region/r.0.0.mca", new Uint8Array([1, 2]));
      await host.files.uploadStream(SERVER, "plugins/Big/data.bin", streamOf("data"));
      await host.files.move(SERVER, "a.txt", "newdir/sub/a.txt");
      await host.addons.upload(SERVER, "mods", "New.jar", new Uint8Array([7]));
      await host.addons.setEnabled(SERVER, "mods", "New.jar", false);
      await unpackArchive(await archiveOf({ "datapacks/": null, "x/y/z.txt": "z" }), server);

      const read = (...parts: string[]) => readFile(path.join(server, ...parts), "utf-8");
      expect(await read("plugins", "NewPlugin", "config.yml")).toBe("a: 1\n");
      expect([...(await readFile(path.join(server, "world", "region", "r.0.0.mca")))]).toEqual([1, 2]);
      expect(await read("plugins", "Big", "data.bin")).toBe("data");
      expect(await read("newdir", "sub", "a.txt")).toBe("x");
      expect([...(await readFile(path.join(server, "mods", ".disabled", "New.jar")))]).toEqual([7]);
      expect(await read("x", "y", "z.txt")).toBe("z");
      expect((await lstat(path.join(server, "datapacks"))).isDirectory()).toBe(true);
    },
  );

  it("fails on any other error, and leaves no empty file of its own behind", async () => {
    await refuseChown("EIO");
    // The folders are there: only the new file's change of owner fails.
    await mkdir(path.join(server, "plugins"));
    await mkdir(path.join(server, "world"));
    await expect(host.addons.upload(SERVER, "plugins", "New.jar", new Uint8Array([1]))).rejects.toMatchObject({
      code: "EIO",
    });
    await expect(host.files.write(SERVER, "plugins/a.yml", "a: 1\n")).rejects.toMatchObject({ code: "EIO" });
    await expect(unpackArchive(await archiveOf({ "world/level.dat": "level" }), server)).rejects.toMatchObject({
      code: "EIO",
    });
    expect(await readdir(path.join(server, "plugins"))).toEqual([]);
    expect(await readdir(path.join(server, "world"))).toEqual([]);
  });

  it("fails on any other error, and leaves no empty folder of its own behind", async () => {
    // A folder the host made and could not give away would stay root's: the
    // game could not write into it.
    await refuseChown("EIO");
    await writeFile(path.join(server, "a.txt"), "x");
    const eio = { code: "EIO" };
    await expect(host.files.write(SERVER, "plugins/NewPlugin/config.yml", "a: 1\n")).rejects.toMatchObject(eio);
    await expect(host.files.upload(SERVER, "world/region/r.0.0.mca", new Uint8Array([1]))).rejects.toMatchObject(eio);
    await expect(host.files.uploadStream(SERVER, "config/Big/data.bin", streamOf("data"))).rejects.toMatchObject(eio);
    await expect(host.files.move(SERVER, "a.txt", "newdir/sub/a.txt")).rejects.toMatchObject(eio);
    await expect(host.addons.upload(SERVER, "mods", "New.jar", new Uint8Array([1]))).rejects.toMatchObject(eio);
    await expect(unpackArchive(await archiveOf({ "datapacks/": null }), server)).rejects.toMatchObject(eio);
    expect(await readdir(server)).toEqual(["a.txt"]);
  });
});

describe("whether the host runs as root", () => {
  it("is decided in one place: contained-file's runsAsRoot", async () => {
    const hostDir = path.resolve(__dirname, "..", "..", "host");
    const own: string[] = [];
    for (const entry of await readdir(hostDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (/function\s+runsAsRoot\b/.test(await readFile(file, "utf-8"))) {
        own.push(path.relative(hostDir, file).split(path.sep).join("/"));
      }
    }
    expect(own).toEqual(["local/contained-file.ts"]);
  });
});

// Run as root on Linux: the panel, the runner and the backup worker do.
describe.skipIf(process.getuid?.() !== 0)("what a host that runs as root makes in a server's folder", () => {
  const GAME = { uid: 1000, gid: 1000 };

  async function ownerOf(...parts: string[]) {
    const { uid, gid } = await lstat(path.join(server, ...parts));
    return { at: parts.join("/"), uid, gid };
  }

  async function expectGame(...made: string[][]) {
    for (const parts of made) expect(await ownerOf(...parts)).toEqual({ at: parts.join("/"), ...GAME });
  }

  beforeEach(() => chown(server, GAME.uid, GAME.gid));

  it("belongs to the game's user after the file manager's write, upload and streamed upload", async () => {
    await host.files.write(SERVER, "plugins/NewPlugin/config.yml", "a: 1\n");
    await host.files.upload(SERVER, "world/region/r.0.0.mca", new Uint8Array([1, 2, 3]));
    await host.files.uploadStream(SERVER, "config/Big/data.bin", streamOf("data"));
    await expectGame(
      ["plugins"],
      ["plugins", "NewPlugin"],
      ["plugins", "NewPlugin", "config.yml"],
      ["world"],
      ["world", "region"],
      ["world", "region", "r.0.0.mca"],
      ["config"],
      ["config", "Big"],
      ["config", "Big", "data.bin"],
    );
  });

  it("belongs to the game's user after a move into folders that were not there", async () => {
    await writeFile(path.join(server, "a.txt"), "x");
    await chown(path.join(server, "a.txt"), GAME.uid, GAME.gid);
    await host.files.move(SERVER, "a.txt", "newdir/sub/a.txt");
    await expectGame(["newdir"], ["newdir", "sub"], ["newdir", "sub", "a.txt"]);
  });

  it("belongs to the game's user after an add-on upload and switch-off", async () => {
    await host.addons.upload(SERVER, "plugins", "New.jar", new Uint8Array([1]));
    await host.addons.setEnabled(SERVER, "plugins", "New.jar", false);
    await expectGame(["plugins"], ["plugins", ".disabled"], ["plugins", ".disabled", "New.jar"]);
  });

  it("belongs to the game's user after a restore, without a chown program to fix it afterwards; a link makes way, its target stays root's", async () => {
    // What the restore makes is given as it is made, not only by `chown -R` at the end.
    const hadPath = process.env.PATH;
    process.env.PATH = path.join(base, "no-programs");
    undo.push(() => {
      process.env.PATH = hadPath;
    });
    await symlink(outside, path.join(server, "plugins"), "dir");
    const archive = await archiveOf({
      "world/": null,
      "world/region/r.0.0.mca": "region",
      "plugins/X/config.yml": "a: 1\n",
    });
    await unpackArchive(archive, server);
    await expectGame(
      ["world"],
      ["world", "region"],
      ["world", "region", "r.0.0.mca"],
      ["plugins"],
      ["plugins", "X"],
      ["plugins", "X", "config.yml"],
    );
    expect((await lstat(path.join(server, "plugins"))).isDirectory()).toBe(true);
    const target = await lstat(outside);
    expect({ uid: target.uid, gid: target.gid }).toEqual({ uid: 0, gid: 0 });
  });
});
