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
let store: PanelStore;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-panel-store-"));
  uploadDir = path.join(root, "world_upload");
  dataDir = path.join(root, "run");
  store = createPanelStore({
    storage: {
      getUploadDir: () => uploadDir,
      getDataDir: () => dataDir,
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
      await store.packs.stageChunk(id, 0, new Uint8Array(8));
      expect(await codeOf(store.packs.stageChunk(id, 1, new Uint8Array(8)))).toBe("TOO_LARGE");
      expect(await store.packs.readStaged(id)).toBeNull();
    } finally {
      if (before === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = before;
    }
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

describe("a modpack file on its way into a new server", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("arrives in pieces: the first starts the file, the others are added", async () => {
    await store.packs.stageChunk(ID, 0, new Uint8Array([1, 2]));
    await store.packs.stageChunk(ID, 1, new Uint8Array([3]));

    expect([...(await store.packs.readStaged(ID))!]).toEqual([1, 2, 3]);

    await store.packs.stageChunk(ID, 0, new Uint8Array([7]));
    expect([...(await store.packs.readStaged(ID))!]).toEqual([7]);
  });

  it("is kept under its id once it was read, until a server takes it", async () => {
    await store.packs.stageChunk(ID, 0, new Uint8Array([4, 5, 6]));

    await store.packs.keep(ID);

    expect(await store.packs.readStaged(ID)).toBeNull();
    expect([...(await store.packs.read(ID))!]).toEqual([4, 5, 6]);
    expect(await readdir(path.join(dataDir, ".mrpack-uploads"))).toEqual([`pack-${ID}.mrpack`]);

    await store.packs.remove(ID);
    expect(await store.packs.read(ID)).toBeNull();
    await store.packs.remove(ID);
  });

  it("is nothing before it arrived", async () => {
    const unknown = "11111111-2222-3333-4444-555555555555";

    expect(await store.packs.readStaged(unknown)).toBeNull();
    expect(await store.packs.read(unknown)).toBeNull();
  });

  it.each(["../../victim", "x/../../victim", "not-a-uuid", "", `${ID}/../x`])(
    "cannot be given the id %j",
    async (id) => {
      await mkdir(dataDir, { recursive: true });
      const victim = path.join(dataDir, "victim.mrpack");
      await writeFile(victim, "keep");

      expect(await codeOf(store.packs.stageChunk(id, 0, new Uint8Array([9])))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.readStaged(id))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.keep(id))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.read(id))).toBe("INVALID_NAME");
      expect(await codeOf(store.packs.remove(id))).toBe("INVALID_NAME");

      expect(await readFile(victim, "utf-8")).toBe("keep");
    },
  );
});
