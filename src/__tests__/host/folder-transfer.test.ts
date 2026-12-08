import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import tar from "tar-stream";
import { createLocalTransfer } from "@/host/local/transfer";
import { MOVE_MAX_ENTRIES } from "@/host/guard";
import { ASIDE_PREFIX, LISTING_PARTS_MAX, STAGING_PREFIX, tarBytesAtMost } from "@/host/paths";
import type { FolderListing, HostTransfer, ServerRef } from "@/host/types";

// A server's folder from one host to another: listed the same way on both
// sides, sent as one tar in the order of the listing, written on the other
// side into a folder of the move's own and only then put in place. Links go
// as links and are never followed; what arrives is checked name by name, and
// nothing outside the move's own folder is ever written or removed.

const POSIX = process.platform !== "win32";
/** Run as root, the host hands what arrives to the game's user, and counts what is anybody else's. */
const AS_ROOT = process.getuid?.() === 0;
const MiB = 1024 * 1024;

let root: string;
let dataDir: string;
let backupDir: string;
let outside: string;
let transfer: HostTransfer;
/** What the data directory's disk has free, as the host is told. */
let free = Number.MAX_SAFE_INTEGER;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-folder-transfer-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  outside = path.join(root, "outside");
  await mkdir(dataDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "secret.txt"), "not the server's");

  const dirOf = (projectKey: string, identifier: string) => path.join(dataDir, `${projectKey}-${identifier}`);
  transfer = createLocalTransfer(
    {
      docker: {} as never,
      storage: {
        getDataDir: () => dataDir,
        getBackupDir: () => backupDir,
        getUploadDir: () => path.join(root, "upload"),
        getServerDataPath: dirOf,
        resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
        ensureServerDir: async () => {},
        deleteServerDir: async () => {},
        getServerDirSize: async () => 0,
      },
    },
    { freeBytes: async () => free },
  );
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  free = Number.MAX_SAFE_INTEGER;
});

function newServer(): ServerRef {
  const n = ++counter;
  return { id: `65f0000000000000000000${String(n % 100).padStart(2, "0")}`, projectKey: "proj", identifier: `mc-${n}` };
}

const folderOf = (server: ServerRef) => path.join(dataDir, `${server.projectKey}-${server.identifier}`);
const moveId = () => randomBytes(12).toString("hex");

async function writeTree(dir: string, files: Record<string, string | Buffer | null>): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const at = path.join(dir, ...name.split("/"));
    if (content === null) {
      await mkdir(at, { recursive: true });
    } else {
      await mkdir(path.dirname(at), { recursive: true });
      await writeFile(at, content);
    }
  }
}

/** A server with these files in its folder (null: an empty folder). */
async function seed(files: Record<string, string | Buffer | null>): Promise<{ server: ServerRef; dir: string }> {
  const server = newServer();
  const dir = folderOf(server);
  await writeTree(dir, files);
  return { server, dir };
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

function streamOf(data: Uint8Array, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= data.byteLength) return controller.close();
      controller.enqueue(data.slice(at, at + chunk));
      at += chunk;
    },
  });
}

interface Entry {
  header: tar.Headers;
  body?: string | Buffer;
}

/** A tar of these entries, made the way a sender would make it. */
async function tarOf(entries: Entry[]): Promise<Buffer> {
  const pack = tar.pack();
  const out = bytesOfNode(pack);
  for (const { header, body } of entries) {
    await new Promise<void>((resolve, reject) => {
      const done = (err?: Error | null) => (err ? reject(err) : resolve());
      if (body !== undefined) pack.entry(header, typeof body === "string" ? Buffer.from(body) : body, done);
      else pack.entry(header, done);
    });
  }
  pack.finalize();
  return out;
}

function bytesOfNode(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => parts.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(parts)));
    stream.on("error", reject);
  });
}

/** The entries of a tar, as names with their kind (and a link's target). */
async function entriesOf(data: Buffer): Promise<string[]> {
  const extract = tar.extract();
  const names: string[] = [];
  const done = new Promise<void>((resolve, reject) => {
    extract.on("entry", (header, stream, next) => {
      names.push(header.type === "symlink" ? `${header.name} -> ${header.linkname}` : `${header.name} (${header.type})`);
      stream.on("end", () => next());
      stream.resume();
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
  });
  extract.end(data);
  await done;
  return names;
}

/** A 512-byte tar header written by hand: of a type and size tar-stream does not make. */
function rawHeader(name: string, typeflag: string, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, "utf-8");
  block.write("0000644 \0", 100);
  block.write("0000000 \0", 108);
  block.write("0000000 \0", 116);
  block.write(size.toString(8).padStart(11, "0") + " ", 124);
  block.write("00000000000 ", 136);
  block.write(typeflag, 156);
  block.write("ustar\u000000", 257, "latin1");
  block.fill(" ", 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}

const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
const END = Buffer.alloc(1024);

/** Moves the server's folder into a move of its own on this same host, as two hosts would. */
async function copied(server: ServerRef, id = moveId()): Promise<{ id: string; listing: FolderListing }> {
  const listing = await transfer.listServer(server);
  const { stream } = await transfer.sendServer(server);
  await transfer.receiveServer(id, stream, {
    expect: { entries: listing.files + listing.folders + listing.links, bytes: listing.bytes },
  });
  return { id, listing };
}

const staging = (id: string) => path.join(dataDir, `${STAGING_PREFIX}${id}`);
const aside = (id: string) => path.join(dataDir, `${ASIDE_PREFIX}${id}`);
const exists = (file: string) => lstat(file).then(() => true, () => false);

/** The file that says which move a server's folder is on its way in. */
const MARK = ".aethera-move";
/** What it holds for a move of a server: exactly this. */
const markOf = (id: string, server: ServerRef) =>
  JSON.stringify({ move: id, project: server.projectKey, identifier: server.identifier });
/** How a host refuses to act on a folder that is not a move's own; the panel matches on it. */
const NOT_THE_MOVES = /^The folder is not this move's: /;

/** Two servers whose folders have one name: project `<p>`'s `b-c` and project `<p>-b`'s `c`. */
function sharingAName(): { one: ServerRef; other: ServerRef } {
  const p = `clash${++counter}`;
  const one = { id: "65f0000000000000000000e1", projectKey: p, identifier: "b-c" };
  const other = { id: "65f0000000000000000000e2", projectKey: `${p}-b`, identifier: "c" };
  return { one, other };
}

async function refusal(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    return { code: (err as { code?: string }).code, message: (err as Error).message };
  }
  throw new Error("It was not refused");
}

/** What `receiveServer` makes of these entries, with room for all of them. */
async function receiving(entries: Entry[] | Buffer, expect = { entries: 100, bytes: MiB }) {
  const id = moveId();
  const data = Buffer.isBuffer(entries) ? entries : await tarOf(entries);
  const result = await refusal(transfer.receiveServer(id, streamOf(data), { expect }));
  return { id, ...result };
}

describe("a folder's listing", () => {
  it("is the same for identical trees, whatever order they were written in", async () => {
    const files: Record<string, string | null> = {
      "server.properties": "motd=hello",
      "world/level.dat": "level",
      "world/region/r.0.0.mca": "region",
      "plugins/a.jar": "jar",
      "logs": null,
    };
    const a = await seed(files);
    const b = await seed(Object.fromEntries(Object.entries(files).reverse()));

    const one = await transfer.listServer(a.server);
    const two = await transfer.listServer(b.server);

    expect(one).toEqual(two);
    expect(one).toMatchObject({ files: 4, folders: 4, links: 0, others: 0, bytes: 24 });
    expect(one.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(one.parts.map((p) => p.name)).toEqual(["logs", "plugins", "server.properties", "world"]);
    expect(one.foreign).toEqual(AS_ROOT ? expect.any(Number) : null);
  });

  it("is the digest of one line per entry, in order, a folder before what is in it", async () => {
    const { server } = await seed({ "b.txt": "bee", "a": null, "a/c.txt": "" });
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const lines = [
      JSON.stringify(["a", "d"]),
      JSON.stringify(["a/c.txt", "f", 0, sha("")]),
      JSON.stringify(["b.txt", "f", 3, sha("bee")]),
    ].map((line) => line + "\n");

    const listing = await transfer.listServer(server);

    expect(listing.digest).toBe(sha(lines.join("")));
    expect(listing.parts).toEqual([
      { name: "a", digest: sha(lines[0] + lines[1]) },
      { name: "b.txt", digest: sha(lines[2]) },
    ]);
  });

  it("differs in its digest and in the part of the top entry when one byte changes", async () => {
    const a = await seed({ "world/region/r.0.0.mca": "region", "plugins/a.jar": "jar" });
    const b = await seed({ "world/region/r.0.0.mca": "regioN", "plugins/a.jar": "jar" });

    const one = await transfer.listServer(a.server);
    const two = await transfer.listServer(b.server);

    expect(one.digest).not.toBe(two.digest);
    expect(differing(one, two)).toEqual(["world"]);
  });

  it("differs in its digest and in the part of the top entry when a file is added", async () => {
    const a = await seed({ "world/level.dat": "level", "plugins/a.jar": "jar" });
    const b = await seed({ "world/level.dat": "level", "plugins/a.jar": "jar", "plugins/extra.jar": "" });

    const one = await transfer.listServer(a.server);
    const two = await transfer.listServer(b.server);

    expect(one.digest).not.toBe(two.digest);
    expect(differing(one, two)).toEqual(["plugins"]);
    expect(two.files).toBe(one.files + 1);
  });

  it.skipIf(!POSIX)("differs in its digest and in the link's part when a link points elsewhere", async () => {
    const a = await seed({ "world/level.dat": "level" });
    const b = await seed({ "world/level.dat": "level" });
    await symlink("world/level.dat", path.join(a.dir, "current"));
    await symlink("world/other.dat", path.join(b.dir, "current"));

    const one = await transfer.listServer(a.server);
    const two = await transfer.listServer(b.server);

    expect(one.digest).not.toBe(two.digest);
    expect(differing(one, two)).toEqual(["current"]);
  });

  it.skipIf(!POSIX)("lists a link as a link and never follows it", async () => {
    const { server, dir } = await seed({ "world/level.dat": "level" });
    await symlink(outside, path.join(dir, "escape"));
    await symlink(path.join(outside, "secret.txt"), path.join(dir, "world", "secret.txt"));

    const listing = await transfer.listServer(server);

    expect(listing).toMatchObject({ files: 1, folders: 1, links: 2, bytes: 5 });
  });

  it.skipIf(!POSIX)("counts what is neither a file, a folder nor a link, and sends none of it", async () => {
    const { server, dir } = await seed({ "world/level.dat": "level" });
    await promisify(execFile)("mkfifo", [path.join(dir, "world", "pipe")]);

    const listing = await transfer.listServer(server);
    const { stream } = await transfer.sendServer(server);

    expect(listing).toMatchObject({ files: 1, folders: 1, links: 0, others: 1 });
    expect(await entriesOf(await bytesOf(stream))).toEqual(["world (directory)", "world/level.dat (file)"]);
  });

  it("names a part for each entry at its top up to LISTING_PARTS_MAX, and none beyond", async () => {
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, ""]));
    const fits = await seed(many(LISTING_PARTS_MAX));
    const over = await seed(many(LISTING_PARTS_MAX + 1));

    expect((await transfer.listServer(fits.server)).parts).toHaveLength(LISTING_PARTS_MAX);
    expect((await transfer.listServer(over.server)).parts).toEqual([]);
  });

  it("is NOT_FOUND for a server without a folder, and for a move that received nothing", async () => {
    expect((await refusal(transfer.listServer(newServer()))).code).toBe("NOT_FOUND");
    expect((await refusal(transfer.sendServer(newServer()))).code).toBe("NOT_FOUND");
    expect((await refusal(transfer.listReceived(moveId()))).code).toBe("NOT_FOUND");
  });

  it("refuses a move id that is not one", async () => {
    for (const bad of ["../x", "", "65F000000000000000000000", "65f0000000000000000000"]) {
      expect((await refusal(transfer.listReceived(bad))).code).toBe("REFUSED");
    }
  });
});

/** The names of the parts two listings disagree on. */
/** A listing without who owns what: that differs between the two sides when the test runs as root. */
function contents(listing: FolderListing): Omit<FolderListing, "foreign"> {
  const { foreign: _foreign, ...rest } = listing;
  return rest;
}

function differing(one: FolderListing, two: FolderListing): string[] {
  const of = (listing: FolderListing) => new Map(listing.parts.map((p) => [p.name, p.digest]));
  const a = of(one);
  const b = of(two);
  return [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
}

describe("a folder sent to another host", () => {
  it("arrives with the same listing, names with blanks and other letters as they were", async () => {
    const { server } = await seed({
      "server.properties": "motd=x",
      "world/level.dat": randomBytes(300 * 1024),
      "world/region/r.0.0.mca": randomBytes(2 * MiB + 7),
      "plugins/My Plugin/config.yml": "a: b",
      "größe ü.txt": "ä",
      "日本/データ.json": "{}",
      "empty.txt": "",
      "logs/archive": null,
      [`${"long-name-".repeat(20)}x/${"deeper-".repeat(20)}y.txt`]: "long",
    });

    const { id, listing } = await copied(server);
    const arrived = await transfer.listReceived(id);

    expect(contents(arrived)).toEqual(contents(listing));
    // Everything that arrived is the game's user's.
    expect(arrived.foreign).toEqual(AS_ROOT ? 0 : null);
    expect(await readFile(path.join(staging(id), "größe ü.txt"), "utf-8")).toBe("ä");
    expect(await readFile(path.join(staging(id), "plugins", "My Plugin", "config.yml"), "utf-8")).toBe("a: b");
  });

  it("says how many entries and bytes arrived", async () => {
    const { server } = await seed({ "a.txt": "abc", "b/c.txt": "de" });
    const listing = await transfer.listServer(server);
    const { stream } = await transfer.sendServer(server);

    const received = await transfer.receiveServer(moveId(), stream, { expect: { entries: 3, bytes: 5 } });

    expect(received).toEqual({ entries: 3, bytes: 5 });
    expect(listing).toMatchObject({ files: 2, folders: 1, bytes: 5 });
  });

  it.skipIf(!POSIX)("keeps each entry's permission bits and modification time", async () => {
    const { server, dir } = await seed({ "run.sh": "#!/bin/sh", "secret.txt": "x", "world/level.dat": "level" });
    const old = new Date("2020-05-06T07:08:09Z");
    await chmod(path.join(dir, "run.sh"), 0o750);
    await chmod(path.join(dir, "secret.txt"), 0o600);
    await chmod(path.join(dir, "world"), 0o710);
    for (const name of ["run.sh", "secret.txt", "world/level.dat", "world"]) {
      await utimes(path.join(dir, ...name.split("/")), old, old);
    }

    const { id } = await copied(server);

    for (const name of ["run.sh", "secret.txt", "world/level.dat", "world"]) {
      const before = await lstat(path.join(dir, ...name.split("/")));
      const after = await lstat(path.join(staging(id), ...name.split("/")));
      expect([name, after.mode & 0o777]).toEqual([name, before.mode & 0o777]);
      expect([name, Math.floor(after.mtimeMs / 1000)]).toEqual([name, Math.floor(before.mtimeMs / 1000)]);
    }
  });

  it.skipIf(!POSIX)("sends a link as a link, never what it points to, and makes it as a link", async () => {
    const { server, dir } = await seed({ "world/level.dat": "level" });
    await symlink(outside, path.join(dir, "escape"));
    await symlink("world/level.dat", path.join(dir, "current"));

    const { stream } = await transfer.sendServer(server);
    const names = await entriesOf(await bytesOf(stream));
    const { id, listing } = await copied(server);

    expect(names).toEqual([
      "current -> world/level.dat",
      `escape -> ${outside}`,
      "world (directory)",
      "world/level.dat (file)",
    ]);
    expect(await readlink(path.join(staging(id), "escape"))).toBe(outside);
    expect((await lstat(path.join(staging(id), "escape"))).isSymbolicLink()).toBe(true);
    expect(contents(await transfer.listReceived(id))).toEqual(contents(listing));
  });

  it("fails the stream when a file changes while it is sent", async () => {
    const { server, dir } = await seed({ "big.bin": randomBytes(16 * MiB), "z.txt": "z" });
    const { stream } = await transfer.sendServer(server);
    const reader = stream.getReader();
    await reader.read();

    await truncate(path.join(dir, "big.bin"), 1024);

    const rest = (async () => {
      for (;;) if ((await reader.read()).done) return;
    })();
    await expect(rest).rejects.toThrow(/changed/);
  });

  it("is made only when it is read, and lets go of the folder when its reader stops", async () => {
    const { server } = await seed({ "big.bin": randomBytes(8 * MiB) });
    const { stream, size } = await transfer.sendServer(server);
    expect(size).toBeNull();
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
  });
});

describe("what arrives for a move", () => {
  it("is refused with a name that leads out of the folder or is not plain", async () => {
    for (const name of ["../x", "/abs", "a\\b", "a/../b", "./a", "a//b", "a/.", "x\0y", "n".repeat(256)]) {
      // A long header carries the name whole: a header of its own would end it at a NUL.
      const header = { name, pax: {} } as tar.Headers;
      const { id, code } = await receiving([{ header, body: "x" }]);
      expect([name, code]).toEqual([name, "REFUSED"]);
      expect(await exists(staging(id))).toBe(false);
    }
    expect(await readdir(root)).toEqual(expect.not.arrayContaining(["x", "abs", "b"]));
  });

  it("is refused for an entry whose folder did not arrive before it", async () => {
    const { id, code } = await receiving([{ header: { name: "world/level.dat" }, body: "x" }]);
    expect(code).toBe("REFUSED");
    expect(await exists(staging(id))).toBe(false);
  });

  it.skipIf(!POSIX)("is refused for an entry that would be written through a link that arrived before it", async () => {
    const target = path.join(outside, "through");
    await mkdir(target, { recursive: true });
    const { id, code } = await receiving([
      { header: { name: "a", type: "symlink", linkname: target } },
      { header: { name: "a/passwd" }, body: "owned" },
    ]);
    expect(code).toBe("REFUSED");
    expect(await readdir(target)).toEqual([]);
    expect(await exists(staging(id))).toBe(false);
  });

  it("is refused for an entry that arrives twice", async () => {
    const { code } = await receiving([
      { header: { name: "a.txt" }, body: "one" },
      { header: { name: "a.txt" }, body: "two" },
    ]);
    expect(code).toBe("REFUSED");
  });

  it.each([
    ["a hard link", { name: "b", type: "link", linkname: "a" }],
    ["a character device", { name: "null", type: "character-device", devmajor: 1, devminor: 3 }],
    ["a block device", { name: "disk", type: "block-device", devmajor: 8, devminor: 0 }],
    ["a pipe", { name: "pipe", type: "fifo" }],
  ] as const)("is refused for %s", async (_what, header) => {
    const { id, code } = await receiving([{ header: { name: "a" }, body: "a" }, { header: { ...header } as tar.Headers }]);
    expect(code).toBe("REFUSED");
    expect(await exists(staging(id))).toBe(false);
  });

  it("is refused for a global header, a long name of GNU's and a header too large for any name", async () => {
    const global = Buffer.from("15 path=evil/x\n");
    const gnu = Buffer.from("x".repeat(200));
    const tooLarge = Buffer.alloc(1024 * 1024, "a");
    for (const data of [
      Buffer.concat([rawHeader("pax_global_header", "g", global.length), padded(global), END]),
      Buffer.concat([rawHeader("././@LongLink", "L", gnu.length), padded(gnu), END]),
      Buffer.concat([rawHeader("PaxHeader", "x", tooLarge.length), tooLarge, END]),
    ]) {
      const { id, code } = await receiving(data);
      expect(code).toBe("REFUSED");
      expect(await exists(staging(id))).toBe(false);
    }
  });

  it("is refused for a long header that would change the size of the entry after it", async () => {
    const pax = Buffer.from("12 size=999\n");
    const { code } = await receiving(
      Buffer.concat([rawHeader("PaxHeader", "x", pax.length), padded(pax), rawHeader("a.txt", "0", 1), padded(Buffer.from("a")), END]),
    );
    expect(code).toBe("REFUSED");
  });

  it("is refused for an empty long header, after which the tar reader would read the rest differently", async () => {
    const { id, code } = await receiving(
      Buffer.concat([rawHeader("PaxHeader", "x", 0), rawHeader("a.txt", "0", 1), padded(Buffer.from("a")), END]),
    );
    expect(code).toBe("REFUSED");
    expect(await exists(staging(id))).toBe(false);
  });

  it("is refused once more bytes arrive than the listing said", async () => {
    const { id, code, message } = await receiving([{ header: { name: "a.txt" }, body: "four" }], { entries: 10, bytes: 3 });
    expect(code).toBe("REFUSED");
    expect(message).toMatch(/bytes/);
    expect(await exists(staging(id))).toBe(false);
  });

  it("is refused once more entries arrive than the listing said", async () => {
    const { id, code, message } = await receiving(
      [
        { header: { name: "a.txt" }, body: "a" },
        { header: { name: "b.txt" }, body: "b" },
      ],
      { entries: 1, bytes: 100 },
    );
    expect(code).toBe("REFUSED");
    expect(message).toMatch(/entries/);
    expect(await exists(staging(id))).toBe(false);
  });

  it("is refused when the move's folder is there already, and that folder is left as it is", async () => {
    const id = moveId();
    await writeTree(staging(id), { "kept.txt": "kept" });

    const result = await refusal(
      transfer.receiveServer(id, streamOf(await tarOf([{ header: { name: "a.txt" }, body: "a" }])), {
        expect: { entries: 1, bytes: 1 },
      }),
    );

    expect(result.code).toBe("REFUSED");
    expect(result.message).toMatch(/there already/);
    expect(await readFile(path.join(staging(id), "kept.txt"), "utf-8")).toBe("kept");
  });

  it("is removed again when the stream fails in the middle of a file", async () => {
    const whole = await tarOf([
      { header: { name: "a.txt" }, body: "a" },
      { header: { name: "big.bin" }, body: randomBytes(MiB) },
    ]);
    const id = moveId();
    let sent = false;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error("The connection was cut"));
        sent = true;
        controller.enqueue(whole.subarray(0, 2048 + 512 + 100_000));
      },
    });

    const result = await refusal(transfer.receiveServer(id, broken, { expect: { entries: 2, bytes: MiB + 1 } }));

    expect(result.message).toMatch(/cut/);
    expect(await exists(staging(id))).toBe(false);
    // Nothing is left that would refuse the next try.
    const again = await transfer.receiveServer(id, streamOf(whole), { expect: { entries: 2, bytes: MiB + 1 } });
    expect(again).toEqual({ entries: 2, bytes: MiB + 1 });
  });

  // The panel's own machine as a move's target takes the same limits as a
  // node's runner (guard.ts): its local host is not guarded.
  it("is refused once more arrives than a tar of what the listing said can hold, and leaves no folder", async () => {
    const expected = { entries: 1, bytes: 1 };
    const tarred = await tarOf([{ header: { name: "a.txt" }, body: "a" }]);
    // What follows is blocks of nothing, which a tar reader passes over.
    const data = Buffer.concat([tarred, Buffer.alloc(tarBytesAtMost(expected) + 512 - tarred.length)]);
    const id = moveId();

    const result = await refusal(transfer.receiveServer(id, streamOf(data), { expect: expected }));

    expect(result.code).toBe("TOO_LARGE");
    expect(await exists(staging(id))).toBe(false);
  });

  it("is refused for more entries than a move takes, and for what it is asked with beyond the two counts", async () => {
    const data = await tarOf([{ header: { name: "a.txt" }, body: "a" }]);
    for (const [expected, options] of [
      [{ entries: MOVE_MAX_ENTRIES + 1, bytes: 1 }, {}],
      [{ entries: 1, bytes: 1, more: 1 }, {}],
      [{ entries: 1, bytes: 1 }, { more: 1 }],
    ] as const) {
      const id = moveId();
      const result = await refusal(
        transfer.receiveServer(id, streamOf(data), { expect: expected, ...options } as never),
      );
      expect([expected, options, result.code]).toEqual([expected, options, "REFUSED"]);
      expect(await exists(staging(id))).toBe(false);
    }
  });

  it("is refused before anything is written when the disk has not room for it", async () => {
    free = 300 * MiB;
    const id = moveId();
    let canceled = false;
    let read = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          read = true;
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 },
    );

    const result = await refusal(transfer.receiveServer(id, stream, { expect: { entries: 1, bytes: 100 * MiB } }));

    expect(result.code).toBe("REFUSED");
    expect(result.message).toMatch(/^Not enough free space/);
    expect(await exists(staging(id))).toBe(false);
    expect(read).toBe(false);
    expect(canceled).toBe(true);
  });
});

describe("a received folder put in place", () => {
  it("moves a folder that is there aside, and removes nothing", async () => {
    const { server } = await seed({ "new.txt": "new" });
    const { id } = await copied(server);
    const target = newServer();
    await writeTree(folderOf(target), { "old.txt": "old" });

    const { movedAside } = await transfer.placeReceived(id, target);

    expect(movedAside).toMatch(new RegExp(`^\\.orphaned-proj-${target.identifier}-`));
    expect(await readFile(path.join(dataDir, movedAside!, "old.txt"), "utf-8")).toBe("old");
    expect(await readFile(path.join(folderOf(target), "new.txt"), "utf-8")).toBe("new");
    expect(await exists(staging(id))).toBe(false);
  });

  it("is put where nothing is, and is NOT_FOUND when nothing was received", async () => {
    const { server } = await seed({ "a.txt": "a" });
    const { id } = await copied(server);
    const target = newServer();

    expect(await transfer.placeReceived(id, target)).toEqual({ movedAside: null });
    expect(await readFile(path.join(folderOf(target), "a.txt"), "utf-8")).toBe("a");
    expect((await refusal(transfer.placeReceived(id, newServer()))).code).toBe("NOT_FOUND");
  });

  it("is taken out and removed again by withdrawPlaced, which finds nothing there without an error", async () => {
    const { server } = await seed({ "a.txt": "a" });
    const id = moveId();
    // The copy is put in place as another server here (one host plays both
    // sides): its mark names that server, as a move's own copy does.
    const target = newServer();
    await writeFile(path.join(folderOf(server), MARK), markOf(id, target));
    await copied(server, id);
    await transfer.placeReceived(id, target);

    await transfer.withdrawPlaced(id, target);

    expect(await exists(folderOf(target))).toBe(false);
    expect(await exists(staging(id))).toBe(false);
    await transfer.withdrawPlaced(id, target);
    expect(await readFile(path.join(folderOf(server), "a.txt"), "utf-8")).toBe("a");
  });

  it("is not withdrawn while the move's folder is there already", async () => {
    const { server } = await seed({ "a.txt": "a" });
    const id = moveId();
    await transfer.markServer(id, server);
    await copied(server, id);
    const placed = newServer();
    await transfer.placeReceived(id, placed);
    await writeTree(staging(id), { "other.txt": "other" });

    expect((await refusal(transfer.withdrawPlaced(id, placed))).code).toBe("REFUSED");
    expect(await readFile(path.join(folderOf(placed), "a.txt"), "utf-8")).toBe("a");
    expect(await readFile(path.join(staging(id), "other.txt"), "utf-8")).toBe("other");
  });

  it("is not withdrawn when the folder in its place is not the move's (another project's that took the name)", async () => {
    // Project <p>'s server b-c was put in place by the move and went again;
    // project <p>-b's new server c has the folder's name now.
    const { one: placed, other } = sharingAName();
    expect(folderOf(placed)).toBe(folderOf(other));
    await writeTree(folderOf(other), { "new.txt": "new" });
    const id = moveId();
    const refused = async () => {
      const result = await refusal(transfer.withdrawPlaced(id, placed));
      expect(result.code).toBe("REFUSED");
      expect(result.message).toMatch(NOT_THE_MOVES);
      expect(await readFile(path.join(folderOf(other), "new.txt"), "utf-8")).toBe("new");
      expect(await exists(staging(id))).toBe(false);
    };

    // No mark of a move at all.
    await refused();
    // The mark of the move that brought the other server here.
    await transfer.markServer(moveId(), other);
    await refused();
    // This move's id, naming the other server (the game may write the mark).
    await transfer.markServer(id, other);
    await refused();
  });

  it("is set aside under its folder of the older naming (its identifier alone), marked for its server", async () => {
    const server = newServer();
    const dir = path.join(dataDir, server.identifier);
    await writeTree(dir, { "a.txt": "a" });
    const id = moveId();
    await writeFile(path.join(dir, MARK), markOf(id, server));
    await transfer.setAside(id, server.identifier);
    expect(await readFile(path.join(aside(id), "a.txt"), "utf-8")).toBe("a");
  });
});

describe("a server's folder marked for a move", () => {
  it("holds the move's mark: the move, the project and the identifier as JSON, and nothing else", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const id = moveId();

    await transfer.markServer(id, server);

    expect(await readFile(path.join(dir, MARK), "utf-8")).toBe(markOf(id, server));
    // Written in one step: nothing else is left in the folder.
    expect((await readdir(dir)).sort()).toEqual([MARK, "a.txt"]);
    if (POSIX) expect((await stat(path.join(dir, MARK))).mode & 0o777).toBe(0o644);
  });

  it("takes the place of a mark that is there: another move's, or none at all", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const first = moveId();
    const second = moveId();

    await transfer.markServer(first, server);
    await transfer.markServer(second, server);
    expect(await readFile(path.join(dir, MARK), "utf-8")).toBe(markOf(second, server));

    await writeFile(path.join(dir, MARK), "not a mark at all, and longer than one");
    await transfer.markServer(first, server);
    expect(await readFile(path.join(dir, MARK), "utf-8")).toBe(markOf(first, server));
    expect((await readdir(dir)).sort()).toEqual([MARK, "a.txt"]);
  });

  it("is refused where a folder has the mark's name, and that folder stays as it is", async () => {
    const { server, dir } = await seed({ "a.txt": "a", [`${MARK}/kept.txt`]: "kept" });

    expect((await refusal(transfer.markServer(moveId(), server))).code).toBe("REFUSED");

    expect(await readFile(path.join(dir, MARK, "kept.txt"), "utf-8")).toBe("kept");
    expect((await readdir(dir)).sort()).toEqual([MARK, "a.txt"]);
  });

  it.skipIf(!POSIX)("is refused where a link has the mark's name, and nothing is written through it", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const target = path.join(outside, `mark-${moveId()}.txt`);
    await writeFile(target, "outside");
    await symlink(target, path.join(dir, MARK));

    expect((await refusal(transfer.markServer(moveId(), server))).code).toBe("REFUSED");

    expect(await readFile(target, "utf-8")).toBe("outside");
    expect((await lstat(path.join(dir, MARK))).isSymbolicLink()).toBe(true);
    expect((await readdir(dir)).sort()).toEqual([MARK, "a.txt"]);
  });

  it("is NOT_FOUND for a server without a folder, and makes none", async () => {
    const server = newServer();
    expect((await refusal(transfer.markServer(moveId(), server))).code).toBe("NOT_FOUND");
    expect(await exists(folderOf(server))).toBe(false);
  });

  it("refuses a move id that is not one, and writes nothing", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    for (const bad of ["../x", "", "65F000000000000000000000", "65f0000000000000000000"]) {
      expect([bad, (await refusal(transfer.markServer(bad, server))).code]).toEqual([bad, "REFUSED"]);
    }
    expect(await readdir(dir)).toEqual(["a.txt"]);
  });

  it.skipIf(!POSIX || !AS_ROOT)("belongs to the owner of the server's folder", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    await chown(dir, 1234, 2345);

    await transfer.markServer(moveId(), server);

    const seen = await stat(path.join(dir, MARK));
    expect([seen.uid, seen.gid, seen.mode & 0o777]).toEqual([1234, 2345, 0o644]);
  });

  it("is listed and copied with the folder like any file", async () => {
    const { server } = await seed({ "a.txt": "a" });
    const id = moveId();
    await transfer.markServer(id, server);

    const { listing } = await copied(server, id);

    expect(listing.parts.map((part) => part.name)).toEqual([MARK, "a.txt"]);
    expect(await readFile(path.join(staging(id), MARK), "utf-8")).toBe(markOf(id, server));
  });
});

// Once a move is confirmed its mark has done its work: it is taken out of
// the server's live folder again, as far as it is still the move's own.
describe("a server's folder unmarked after its move", () => {
  it("loses the move's own mark, and nothing else", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const id = moveId();
    await transfer.markServer(id, server);

    await transfer.unmarkServer(id, server);

    expect(await readdir(dir)).toEqual(["a.txt"]);
  });

  it("keeps another move's mark, and a mark that is not one", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const id = moveId();
    const other = moveId();
    await transfer.markServer(other, server);

    await transfer.unmarkServer(id, server);
    expect(await readFile(path.join(dir, MARK), "utf-8")).toBe(markOf(other, server));

    // The move's id in it, but not as a mark is written.
    const notAMark = `${markOf(id, server)} and more`;
    await writeFile(path.join(dir, MARK), notAMark);
    await transfer.unmarkServer(id, server);
    expect(await readFile(path.join(dir, MARK), "utf-8")).toBe(notAMark);
  });

  it("keeps a folder that has the mark's name, and what is in it", async () => {
    const { server, dir } = await seed({ "a.txt": "a", [`${MARK}/kept.txt`]: "kept" });

    await transfer.unmarkServer(moveId(), server);

    expect(await readFile(path.join(dir, MARK, "kept.txt"), "utf-8")).toBe("kept");
  });

  it.skipIf(!POSIX)("keeps a link that has the mark's name, and what it points to", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const id = moveId();
    const target = path.join(outside, `unmark-${id}.txt`);
    await writeFile(target, markOf(id, server));
    await symlink(target, path.join(dir, MARK));

    await transfer.unmarkServer(id, server);

    expect((await lstat(path.join(dir, MARK))).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf-8")).toBe(markOf(id, server));
  });

  it("is no error for a folder without a mark, nor for a server without a folder (none is made)", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    await transfer.unmarkServer(moveId(), server);
    expect(await readdir(dir)).toEqual(["a.txt"]);

    const none = newServer();
    await transfer.unmarkServer(moveId(), none);
    expect(await exists(folderOf(none))).toBe(false);
  });

  it("refuses a move id that is not one, and removes nothing", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    await transfer.markServer(moveId(), server);
    for (const bad of ["../x", "", "65F000000000000000000000"]) {
      expect([bad, (await refusal(transfer.unmarkServer(bad, server))).code]).toEqual([bad, "REFUSED"]);
    }
    expect((await readdir(dir)).sort()).toEqual([MARK, "a.txt"]);
  });
});

describe("the source's folder set aside", () => {
  it("is set aside and put back, each done once and then again without an error", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const id = moveId();
    const folder = path.basename(dir);
    await transfer.markServer(id, server);

    await transfer.setAside(id, folder);
    await transfer.setAside(id, folder);
    expect(await exists(dir)).toBe(false);
    expect(await readFile(path.join(aside(id), "a.txt"), "utf-8")).toBe("a");
    expect(await transfer.asideSize(id)).toBe(1 + Buffer.byteLength(markOf(id, server)));

    await transfer.restoreAside(id, folder);
    await transfer.restoreAside(id, folder);
    expect(await readFile(path.join(dir, "a.txt"), "utf-8")).toBe("a");
    expect(await exists(aside(id))).toBe(false);
    expect(await transfer.asideSize(id)).toBeNull();
    expect((await transfer.listServer(server)).files).toBe(2);
  });

  it("is NOT_FOUND when neither is there, and REFUSED when both are", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const folder = path.basename(dir);
    expect((await refusal(transfer.setAside(moveId(), "proj-none"))).code).toBe("NOT_FOUND");
    expect((await refusal(transfer.restoreAside(moveId(), "proj-none"))).code).toBe("NOT_FOUND");

    const id = moveId();
    await transfer.markServer(id, server);
    await writeTree(aside(id), { "b.txt": "b" });
    expect((await refusal(transfer.setAside(id, folder))).code).toBe("REFUSED");
    expect((await refusal(transfer.restoreAside(id, folder))).code).toBe("REFUSED");
    expect(await readFile(path.join(dir, "a.txt"), "utf-8")).toBe("a");
    expect(await readFile(path.join(aside(id), "b.txt"), "utf-8")).toBe("b");
  });

  it("is refused for a folder without the move's mark, and the folder stays where it is", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const folder = path.basename(dir);
    const id = moveId();
    const refused = async (what: string) => {
      const result = await refusal(transfer.setAside(id, folder));
      expect([what, result.code]).toEqual([what, "REFUSED"]);
      expect([what, result.message]).toEqual([what, expect.stringMatching(NOT_THE_MOVES)]);
      expect(await readFile(path.join(dir, "a.txt"), "utf-8")).toBe("a");
      expect(await exists(aside(id))).toBe(false);
    };

    await refused("no mark");
    await transfer.markServer(moveId(), server);
    await refused("another move's mark");
    for (const [what, text] of [
      ["not JSON", "not json"],
      ["not a mark", JSON.stringify([id, server.projectKey, server.identifier])],
      ["a mark without its server", JSON.stringify({ move: id })],
      ["a mark larger than 4 KiB", markOf(id, server) + " ".repeat(5000)],
      // The game may write the mark: one with the move's id that names a
      // server of another folder is not this folder's.
      ["the move's mark for another server", markOf(id, { ...server, projectKey: "other", identifier: "srv" })],
    ]) {
      await writeFile(path.join(dir, MARK), text);
      await refused(what);
    }
    await rm(path.join(dir, MARK));
    await writeTree(path.join(dir, MARK), { inside: markOf(id, server) });
    await refused("a folder in the mark's place");
    await rm(path.join(dir, MARK), { recursive: true });

    // With the move's own mark it is set aside, and then done without a word.
    await transfer.markServer(id, server);
    await transfer.setAside(id, folder);
    await transfer.setAside(id, folder);
    expect(await exists(dir)).toBe(false);
    expect(await readFile(path.join(aside(id), "a.txt"), "utf-8")).toBe("a");
  });

  it("leaves another project's folder that took the name alone", async () => {
    // Project <p>'s server b-c was marked for the move; its folder went, and
    // project <p>-b's new server c (which came by a move of its own) has the name.
    const { one: moved, other } = sharingAName();
    await writeTree(folderOf(moved), { "old.txt": "old" });
    const id = moveId();
    await transfer.markServer(id, moved);
    await rm(folderOf(moved), { recursive: true });
    await writeTree(folderOf(other), { "new.txt": "new" });
    await transfer.markServer(moveId(), other);

    const result = await refusal(transfer.setAside(id, path.basename(folderOf(other))));

    expect(result.code).toBe("REFUSED");
    expect(result.message).toMatch(NOT_THE_MOVES);
    expect(await readFile(path.join(folderOf(other), "new.txt"), "utf-8")).toBe("new");
    expect(await exists(aside(id))).toBe(false);
  });

  it.skipIf(!POSIX)("is refused for a mark that is a link, and for a folder that is a link, even to the move's mark", async () => {
    const { server, dir } = await seed({ "a.txt": "a" });
    const id = moveId();
    const elsewhere = path.join(outside, `marked-${id}`);
    await writeTree(elsewhere, { [MARK]: markOf(id, server) });

    await symlink(path.join(elsewhere, MARK), path.join(dir, MARK));
    expect((await refusal(transfer.setAside(id, path.basename(dir)))).message).toMatch(NOT_THE_MOVES);
    expect(await readFile(path.join(dir, "a.txt"), "utf-8")).toBe("a");

    const linked = `proj-linked-${id}`;
    await symlink(elsewhere, path.join(dataDir, linked));
    expect((await refusal(transfer.setAside(id, linked))).message).toMatch(NOT_THE_MOVES);
    expect((await lstat(path.join(dataDir, linked))).isSymbolicLink()).toBe(true);
    expect(await exists(aside(id))).toBe(false);
  });

  it("is refused for a folder that is hidden or a path", async () => {
    for (const folder of [".orphaned-x", `${STAGING_PREFIX}${moveId()}`, "a/b", "..", "", "a\\b"]) {
      expect([folder, (await refusal(transfer.setAside(moveId(), folder))).code]).toEqual([folder, "REFUSED"]);
      expect([folder, (await refusal(transfer.restoreAside(moveId(), folder))).code]).toEqual([folder, "REFUSED"]);
    }
  });

  it("and what was received are removed with nothing else", async () => {
    const id = moveId();
    const other = moveId();
    const { dir } = await seed({ "server.txt": "server" });
    const orphaned = path.join(dataDir, `.orphaned-proj-x-${Date.now()}`);
    await writeTree(orphaned, { "o.txt": "o" });
    await writeTree(aside(id), { "left.txt": "left" });
    await writeTree(staging(id), { "came.txt": "came" });
    await writeTree(aside(other), { "left.txt": "other" });
    await writeTree(staging(other), { "came.txt": "other" });
    if (POSIX) {
      await symlink(dir, path.join(aside(id), "link-to-server"));
      await symlink(orphaned, path.join(staging(id), "link-to-orphaned"));
    }

    await transfer.removeAside(id);
    await transfer.discardReceived(id);
    await transfer.removeAside(id);
    await transfer.discardReceived(id);

    expect(await exists(aside(id))).toBe(false);
    expect(await exists(staging(id))).toBe(false);
    expect(await readFile(path.join(dir, "server.txt"), "utf-8")).toBe("server");
    expect(await readFile(path.join(orphaned, "o.txt"), "utf-8")).toBe("o");
    expect(await readFile(path.join(aside(other), "left.txt"), "utf-8")).toBe("other");
    expect(await readFile(path.join(staging(other), "came.txt"), "utf-8")).toBe("other");
  });
});

describe("a backup archive's checksum", () => {
  it("is its size and SHA-256, and NOT_FOUND for an archive that is not there", async () => {
    const data = randomBytes(3 * MiB + 1);
    const server = newServer();
    await mkdir(path.join(backupDir, server.id), { recursive: true });
    await writeFile(path.join(backupDir, server.id, "a.tar.gz"), data);

    expect(await transfer.checksumArchive(`${server.id}/a.tar.gz`)).toEqual({
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
    expect((await refusal(transfer.checksumArchive(`${server.id}/none.tar.gz`))).code).toBe("NOT_FOUND");
    expect((await refusal(transfer.checksumArchive("../outside/secret.txt"))).code).toBe("OUTSIDE_SERVER_DIR");
    expect((await stat(path.join(backupDir, server.id, "a.tar.gz"))).size).toBe(data.length);
  });
});
