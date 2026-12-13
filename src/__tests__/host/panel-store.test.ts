import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createPanelStore } from "@/host/local";
import type { PanelStore } from "@/host/types";

// What the panel keeps on its own machine without it belonging to a server:
// the files users upload, and modpack files on their way into a new server.

let root: string;
let uploadDir: string;
let dataDir: string;
let backupDir: string;
let store: PanelStore;

/** The user the uploads of these tests belong to. */
const OWNER = "65f00000000000000000a0a0";

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-panel-store-"));
  uploadDir = path.join(root, "world_upload");
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  store = createPanelStore({
    storage: {
      getUploadDir: () => uploadDir,
      getDataDir: () => dataDir,
      getBackupDir: () => backupDir,
    },
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function codeOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "nothing thrown";
}

describe("a backup archive uploaded in pieces to be imported", () => {
  it("waits in the import folder of the backup directory, where the import takes it from", async () => {
    const uploadId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const record = { target: { kind: "import", id: "backups" }, purpose: "import", size: 5 };
    const limits = { max: 100, maxOpen: 3, idleMs: 60_000, alsoOpen: () => [] as string[] };

    expect(await store.importUploads.append(OWNER, uploadId, 0, new Uint8Array([1, 2, 3]), record, limits)).toBe(3);

    const imports = path.join(backupDir, "imports");
    expect((await readdir(imports)).sort()).toEqual([`upload-${OWNER}-${uploadId}.json`, `upload-${OWNER}-${uploadId}.tmp`]);
    expect(store.importUploads.fileName(OWNER, uploadId)).toBe(`upload-${OWNER}-${uploadId}.tmp`);
    expect(await store.importUploads.list(OWNER)).toEqual([{ uploadId, size: 5 }]);
    // Not among the uploads for a server.
    expect(await store.pieceUploads.list(OWNER)).toEqual([]);
    await store.importUploads.remove(OWNER, uploadId);
    expect(await readdir(imports)).toEqual([]);
  });
});

const HOSTILE_NAMES = ["../escaped.txt", "a/b.txt", "a\\b.txt", "..", ".", "", "/etc/escaped.txt"];

describe("a file a user uploaded", () => {
  it("is stored in the upload directory under the name it is given, and read back", async () => {
    await store.uploads.save("my-world-world.zip", new Uint8Array([1, 2, 3]));

    expect([...(await readFile(path.join(uploadDir, "my-world-world.zip")))]).toEqual([1, 2, 3]);
    const stream = await store.uploads.open("my-world-world.zip");
    expect([...new Uint8Array(await new Response(stream).arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it("is removed", async () => {
    await store.uploads.save("gone.txt", new Uint8Array([1]));

    await store.uploads.remove("gone.txt");

    expect(await exists(path.join(uploadDir, "gone.txt"))).toBe(false);
  });

  it.each(HOSTILE_NAMES)("cannot be named %j", async (name) => {
    await writeFile(path.join(root, "escaped.txt"), "keep");

    expect(await codeOf(store.uploads.save(name, new Uint8Array([9])))).toBe("INVALID_NAME");
    expect(await codeOf(store.uploads.open(name))).toBe("INVALID_NAME");
    expect(await codeOf(store.uploads.remove(name))).toBe("INVALID_NAME");

    expect(await readFile(path.join(root, "escaped.txt"), "utf-8")).toBe("keep");
  });
});

describe("a modpack file that is still arriving", () => {
  it("may not grow beyond the size an upload may have; what arrived is removed", async () => {
    const id = "bbbbbbbb-0000-0000-0000-000000000001";
    const before = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = "10";
    try {
      await store.packs.stageChunk(id, 0, new Uint8Array(8), OWNER);
      expect(await codeOf(store.packs.stageChunk(id, 8, new Uint8Array(8), OWNER))).toBe("TOO_LARGE");
      expect(await exists(path.join(dataDir, ".mrpack-uploads", `upload-${OWNER}-${id}.tmp`))).toBe(false);
    } finally {
      if (before === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = before;
    }
  });

  it("belongs to the user who started it, also once it is kept", async () => {
    const id = "bbbbbbbb-0000-0000-0000-000000000009";
    const alice = "65f0000000000000000000a1";
    const bob = "65f0000000000000000000b2";
    await store.packs.stageChunk(id, 0, new Uint8Array([1, 2]), alice);

    expect(await codeOf(store.packs.stageChunk(id, 2, new Uint8Array([9]), bob))).toBe("NOT_FOUND");
    expect(await store.packs.stagedIndex(id, bob)).toBeNull();
    await store.packs.keep(id, alice);
    expect(await store.packs.open(id, bob)).toBeNull();
    expect(await store.packs.open(id, alice)).not.toBeNull();
    await store.packs.remove(id, alice);
  });

  it("is removed when it has waited more than a day, and so is a kept one", async () => {
    const dir = path.join(dataDir, ".mrpack-uploads");
    await mkdir(dir, { recursive: true });
    const old = path.join(dir, "upload-bbbbbbbb-0000-0000-0000-000000000002.tmp");
    const oldKept = path.join(dir, "pack-bbbbbbbb-0000-0000-0000-000000000003.mrpack");
    const fresh = path.join(dir, "upload-bbbbbbbb-0000-0000-0000-000000000004.tmp");
    for (const file of [old, oldKept, fresh]) await writeFile(file, "x");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const file of [old, oldKept]) await utimes(file, twoDaysAgo, twoDaysAgo);

    expect(await store.packs.sweepStaged(24 * 60 * 60 * 1000)).toBe(2);

    expect(await exists(old)).toBe(false);
    expect(await exists(oldKept)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    await rm(fresh);
  });
});

/** An .mrpack (a zip) with these entries. */
async function mrpack(entries: Record<string, string>): Promise<Uint8Array> {
  const archiver = (await import("archiver")).default;
  const archive = archiver("zip");
  const chunks: Buffer[] = [];
  archive.on("data", (chunk: Buffer) => chunks.push(chunk));
  for (const [name, content] of Object.entries(entries)) archive.append(content, { name });
  await archive.finalize();
  return new Uint8Array(Buffer.concat(chunks));
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const bytes: number[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes;
    bytes.push(...value);
  }
}

describe("a modpack file on its way into a new server", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const staged = () => path.join(dataDir, ".mrpack-uploads", `upload-${OWNER}-${ID}.tmp`);

  it("arrives in pieces: the first starts the file, the others are added", async () => {
    await store.packs.stageChunk(ID, 0, new Uint8Array([1, 2]), OWNER);
    await store.packs.stageChunk(ID, 2, new Uint8Array([3]), OWNER);

    expect([...(await readFile(staged()))]).toEqual([1, 2, 3]);

    await store.packs.stageChunk(ID, 0, new Uint8Array([7]), OWNER);
    expect([...(await readFile(staged()))]).toEqual([7]);
  });

  it("is described by its modrinth.index.json alone, read from the file on disk", async () => {
    const index = JSON.stringify({ name: "Pack", dependencies: { minecraft: "1.21" } });
    await store.packs.stageChunk(ID, 0, await mrpack({ "modrinth.index.json": index, "overrides/a.txt": "x" }), OWNER);

    expect(await store.packs.stagedIndex(ID, OWNER)).toBe(index);
  });

  it.each([
    ["no modrinth.index.json", async () => mrpack({ "a.txt": "x" }), /modrinth\.index\.json/],
    ["no zip at all", async () => new Uint8Array(Buffer.from("not a zip")), /not an \.mrpack/],
  ])("is refused with a plain message when it has %s", async (_what, make, message) => {
    await store.packs.stageChunk(ID, 0, await make(), OWNER);

    await expect(store.packs.stagedIndex(ID, OWNER)).rejects.toThrow(message);
  });

  it("is refused when its modrinth.index.json is larger than a megabyte", async () => {
    await store.packs.stageChunk(ID, 0, await mrpack({ "modrinth.index.json": "x".repeat(1024 * 1024 + 1) }), OWNER);

    expect(await codeOf(store.packs.stagedIndex(ID, OWNER))).toBe("TOO_LARGE");
  });

  it("is kept under its id once it was read, until a server takes it as a stream", async () => {
    await store.packs.stageChunk(ID, 0, new Uint8Array([4, 5, 6]), OWNER);

    await store.packs.keep(ID, OWNER);

    expect(await store.packs.stagedIndex(ID, OWNER)).toBeNull();
    expect(await readAll((await store.packs.open(ID, OWNER))!)).toEqual([4, 5, 6]);
    expect(await readdir(path.join(dataDir, ".mrpack-uploads"))).toEqual([`pack-${OWNER}-${ID}.mrpack`]);

    await store.packs.remove(ID, OWNER);
    expect(await store.packs.open(ID, OWNER)).toBeNull();
    await store.packs.remove(ID, OWNER);
  });

  it("is nothing before it arrived", async () => {
    const unknown = "11111111-2222-3333-4444-555555555555";

    expect(await store.packs.stagedIndex(unknown, OWNER)).toBeNull();
    expect(await store.packs.open(unknown, OWNER)).toBeNull();
  });

  it.each(["../../victim", "x/../../victim", "not-a-uuid", "", `${ID}/../x`, ID.toUpperCase()])(
    "cannot be given the id %j",
    async (id) => {
      await mkdir(dataDir, { recursive: true });
      const victim = path.join(dataDir, "victim.mrpack");
      await writeFile(victim, "keep");

      expect(await codeOf(store.packs.stageChunk(id, 0, new Uint8Array([9]), OWNER))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.stagedIndex(id, OWNER))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.keep(id, OWNER))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.open(id, OWNER))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.remove(id, OWNER))).toBe("INVALID_NAME");

      expect(await readFile(victim, "utf-8")).toBe("keep");
    },
  );
});
