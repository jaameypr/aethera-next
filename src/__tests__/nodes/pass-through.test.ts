import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import tar from "tar-stream";
import { listFolder, sendFolder } from "@/host/local/folder-transfer";
import { LISTING_PARTS_MAX } from "@/host/paths";
import { passArchive, passFolder, sameArchive } from "@/lib/moves/pass-through";

// What passes through the panel between a move's source and its target is
// read as it passes: a server's folder comes to the same listing as the
// source's (the same rule), an archive to the same checksum; nothing is read
// faster than the target reads, and what is not a tar a source sends is not
// passed on.

const POSIX = process.platform !== "win32";
let root: string;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-pass-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function folderWith(files: Record<string, string | Buffer>): Promise<string> {
  const dir = path.join(root, `f${++counter}`);
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (name.endsWith("/")) {
      await mkdir(path.join(dir, name), { recursive: true });
      continue;
    }
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

/** Reads a stream to its end, as a target would. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) parts.push(chunk);
  return Buffer.concat(parts);
}

function streamOf(data: Uint8Array, chunk = 64 * 1024): { stream: ReadableStream<Uint8Array>; pulls: () => number; canceled: () => boolean } {
  let at = 0;
  let pulls = 0;
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        if (at >= data.byteLength) return controller.close();
        controller.enqueue(data.slice(at, at + chunk));
        at += chunk;
      },
      cancel() {
        canceled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulls: () => pulls, canceled: () => canceled };
}

async function tarOf(entries: { header: tar.Headers; body?: string }[]): Promise<Buffer> {
  const pack = tar.pack();
  const parts: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    pack.on("data", (chunk: Buffer) => parts.push(chunk));
    pack.on("end", () => resolve(Buffer.concat(parts)));
    pack.on("error", reject);
  });
  for (const { header, body } of entries) {
    await new Promise<void>((resolve, reject) => {
      const cb = (err?: Error | null) => (err ? reject(err) : resolve());
      if (body !== undefined) pack.entry(header, Buffer.from(body), cb);
      else pack.entry(header, cb);
    });
  }
  pack.finalize();
  return done;
}

describe("a server's folder passing through the panel", () => {
  it("comes to the listing its source makes of it, and passes on unchanged", async () => {
    const dir = await folderWith({
      "server.properties": "motd=hello\n",
      "empty.txt": "",
      "world/region/r.0.0.mca": Buffer.alloc(700_000, 7),
      "world/level.dat": Buffer.from([1, 2, 3]),
      "Name with spaces and Ümlaut.txt": "ü",
      "B-upper.txt": "b",
      "a-lower.txt": "a",
      "empty-folder/": "",
    });
    if (POSIX) await symlink("world/level.dat", path.join(dir, "level-link"));
    const listing = await listFolder(dir);
    const sent = await readAll(await sendFolder(dir));

    const passing = passFolder(streamOf(sent).stream);
    const passed = await readAll(passing.stream);

    expect(passed.equals(sent)).toBe(true);
    expect(passing.failure()).toBeNull();
    const { others: _others, foreign: _foreign, ...want } = listing;
    expect(passing.seen()).toEqual(want);
  });

  it("names no parts beyond LISTING_PARTS_MAX entries at its top, as the source does not", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i <= LISTING_PARTS_MAX; i++) files[`f${i}.txt`] = String(i);
    const dir = await folderWith(files);
    const listing = await listFolder(dir);
    const passing = passFolder(await sendFolder(dir));
    await readAll(passing.stream);
    expect(listing.parts).toEqual([]);
    expect(passing.seen()).toMatchObject({ digest: listing.digest, parts: [] });
  });

  it("differs from the listing in its digest and the part of the entry when one byte changes on its way", async () => {
    const dir = await folderWith({ "server.properties": "motd=hello\n", "world/level.dat": "level" });
    const listing = await listFolder(dir);
    const sent = await readAll(await sendFolder(dir));
    const at = sent.indexOf("motd=hello");
    sent.write("motd=HELLO", at);

    const passing = passFolder(streamOf(sent).stream);
    await readAll(passing.stream);
    const seen = passing.seen()!;
    expect(seen.digest).not.toBe(listing.digest);
    expect(seen.parts.find((p) => p.name === "server.properties")?.digest).not.toBe(
      listing.parts.find((p) => p.name === "server.properties")?.digest,
    );
    expect(seen.parts.find((p) => p.name === "world")).toEqual(listing.parts.find((p) => p.name === "world"));
  });

  it("reads nothing of the source before the target reads", async () => {
    const dir = await folderWith({ "a.txt": "a" });
    const source = streamOf(await readAll(await sendFolder(dir)), 512);
    const passing = passFolder(source.stream);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(source.pulls()).toBe(0);
    const reader = passing.stream.getReader();
    await reader.read();
    expect(source.pulls()).toBe(1);
    await reader.cancel();
    expect(source.canceled()).toBe(true);
  });

  it("does not pass on what is not a tar a source sends, and lets go of the source", async () => {
    for (const bad of [
      await tarOf([{ header: { name: "a.txt", type: "link", linkname: "b.txt" } }]),
      await tarOf([{ header: { name: "a.txt", type: "file", size: 1 }, body: "a" }]).then((data) => data.subarray(0, 600)),
    ]) {
      const source = streamOf(bad, 512);
      const passing = passFolder(source.stream);
      await expect(readAll(passing.stream)).rejects.toThrow(/not a tar of a server's folder/);
      expect(passing.failure()).toMatch(/^What the source sent is not a tar of a server's folder: /);
      expect(passing.seen()).toBeNull();
    }
  });

  it("lets go of the source when stopped, whether or not the target read", async () => {
    const dir = await folderWith({ "a.txt": "a" });
    const unread = streamOf(await readAll(await sendFolder(dir)));
    await passFolder(unread.stream).stop();
    expect(unread.canceled()).toBe(true);

    const read = streamOf(await readAll(await sendFolder(dir)), 512);
    const passing = passFolder(read.stream);
    const reader = passing.stream.getReader();
    await reader.read();
    await passing.stop();
    expect(read.canceled()).toBe(true);
    expect(passing.seen()).toBeNull();
  });
});

describe("an archive passing through the panel", () => {
  it("comes to its checksum, and passes on unchanged", async () => {
    const bytes = Buffer.alloc(300_000).map((_, i) => i % 251);
    const passing = passArchive(streamOf(bytes).stream);
    expect((await readAll(passing.stream)).equals(bytes)).toBe(true);
    const sum = { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    expect(passing.seen()).toEqual(sum);
    expect(sameArchive(passing.seen(), sum)).toBe(true);
    expect(sameArchive(passing.seen(), { ...sum, size: sum.size - 1 })).toBe(false);
    expect(sameArchive(null, sum)).toBe(false);
  });

  it("has seen nothing whole before its end", async () => {
    const passing = passArchive(streamOf(Buffer.alloc(2048, 1), 512).stream);
    const reader = passing.stream.getReader();
    await reader.read();
    expect(passing.seen()).toBeNull();
    await passing.stop();
  });
});
