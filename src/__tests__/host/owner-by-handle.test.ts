import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import tar from "tar-stream";
import { createLocalHost } from "@/host/local";
import { unpackArchive } from "@/host/local/backup-archives";
import { writeProxySetup } from "@/host/routing/proxy-setup";
import type { Host, ServerRef } from "@/host/types";

// What the host makes in a server's folder as root it gives to the game's
// user. A change of owner by name follows a link that stands at that name,
// and the game can put one there at any moment: what the link points to, a
// file of the host, would be given to the game's user instead. So the host
// gives an owner only through the handle it opened (fchown), and a link only
// as the link itself (lchown, which never follows it). Here every change of
// owner by name is recorded, with whether the name was a link then, and none
// is done; nor is one through a handle, so this runs as any user.
//
// On Linux only: there every folder is named through its open handle. On
// Windows and macOS (development) a folder is named by a path that was
// checked to hold no link, and a copied folder is given its owner by that path.

const byName = vi.hoisted(() => [] as { call: string; at: string; link: boolean }[]);

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const record = (call: string) => async (at: unknown) => {
    const link = await real.lstat(at as string).then((seen) => seen.isSymbolicLink(), () => false);
    byName.push({ call, at: String(at), link });
  };
  const chown = record("chown");
  const lchown = record("lchown");
  return { ...real, chown, lchown, default: { ...real, chown, lchown } };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const linkAt = (at: unknown) => {
    try {
      return real.lstatSync(at as string).isSymbolicLink();
    } catch {
      return false;
    }
  };
  const recordSync = (call: string) => (at: unknown) => {
    byName.push({ call, at: String(at), link: linkAt(at) });
  };
  const recordCallback = (call: string) => (at: unknown, _uid: number, _gid: number, done: (err: null) => void) => {
    byName.push({ call, at: String(at), link: linkAt(at) });
    done(null);
  };
  const promises = { ...real.promises, chown: async (at: unknown) => recordSync("promises.chown")(at), lchown: async (at: unknown) => recordSync("promises.lchown")(at) };
  const own = {
    chown: recordCallback("chown"),
    lchown: recordCallback("lchown"),
    chownSync: recordSync("chownSync"),
    lchownSync: recordSync("lchownSync"),
    promises,
  };
  return { ...real, ...own, default: { ...real, ...own } };
});

const SERVER: ServerRef = { id: "65f000000000000000000001", projectKey: "proj", identifier: "mc" };
const MOVE = "65f0000000000000000000aa";

let base: string;
let server: string;
let host: Host;
let undo: (() => void)[];
/** What was given an owner through a handle. */
let given: number;

beforeEach(async () => {
  byName.length = 0;
  given = 0;
  undo = [];
  base = await mkdtemp(path.join(os.tmpdir(), "owner-by-handle-"));
  const dataDir = path.join(base, "run");
  server = path.join(dataDir, "proj-mc");
  await mkdir(server, { recursive: true });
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

  // The host runs as root, as the panel, the runner and the backup worker do.
  const had = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "getuid", { value: () => 0, configurable: true, writable: true });
  undo.push(() => {
    if (had) Object.defineProperty(process, "getuid", had);
    else Reflect.deleteProperty(process, "getuid");
  });

  const probe = await open(server, "r");
  const handles = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const spy = vi.spyOn(handles, "chown").mockImplementation(async () => {
    given += 1;
  });
  undo.push(() => spy.mockRestore());
});

afterEach(async () => {
  for (const step of undo.reverse()) step();
  await rm(base, { recursive: true, force: true });
});

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function archiveOf(entries: Record<string, string | null>): Promise<string> {
  const file = path.join(base, "restore.tar.gz");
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

describe.skipIf(process.platform !== "linux")("the owner of what the host makes in a server's folder", () => {
  it("is given through the handle by every writer, never by a name that may be a link", async () => {
    await writeFile(path.join(server, "a.txt"), "x");
    // A link in the folder: a folder copied in with it gives it its owner as the link it is.
    await symlink("a.txt", path.join(server, "to-a"));

    await host.files.write(SERVER, "plugins/NewPlugin/config.yml", "a: 1\n");
    await host.files.upload(SERVER, "world/region/r.0.0.mca", new Uint8Array([1, 2, 3]));
    await host.files.uploadStream(SERVER, "config/Big/data.bin", streamOf("data"));
    await host.files.move(SERVER, "a.txt", "newdir/sub/a.txt");
    await host.addons.upload(SERVER, "mods", "New.jar", new Uint8Array([1]));
    await host.addons.setEnabled(SERVER, "mods", "New.jar", false);
    await unpackArchive(await archiveOf({ "datapacks/": null, "x/y/z.txt": "z" }), server);
    await writeProxySetup(server, "paper", "10.213.0.2");
    await host.textFiles.create(SERVER, "eula.txt", "eula=true\n", { uid: 1000, gid: 1000 });
    await host.transfer.markServer(MOVE, SERVER);
    const listing = await host.transfer.listServer(SERVER);
    const { stream } = await host.transfer.sendServer(SERVER);
    await host.transfer.receiveServer(MOVE, stream, {
      expect: { entries: listing.files + listing.folders + listing.links, bytes: listing.bytes },
    });

    expect(given).toBeGreaterThan(20);
    // The copied folder's link, given its owner as the link itself.
    expect(byName.filter((change) => change.call === "lchown" && change.link)).toHaveLength(1);
    expect(byName.filter((change) => !(change.call === "lchown" && change.link))).toEqual([]);
  });
});
