import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";

// Uploads that never finished, and modpack files no server took, are removed
// after a day: when the panel starts, and once an hour after that.

let root: string;
let old: string[];

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-staged-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
  process.env.AETHERA_WORLD_UPLOAD_DIR = path.join(root, "world_upload");
});

afterAll(async () => {
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
  delete process.env.AETHERA_WORLD_UPLOAD_DIR;
  await rm(root, { recursive: true, force: true });
});

async function seedOld() {
  const imports = path.join(root, "backup", "imports");
  const packs = path.join(root, "run", ".mrpack-uploads");
  const pieces = path.join(root, "run", ".uploads-in-pieces");
  await mkdir(imports, { recursive: true });
  await mkdir(packs, { recursive: true });
  await mkdir(pieces, { recursive: true });
  old = [
    path.join(pieces, "upload-aaaaaaaa-dddddddd-0000-0000-0000-000000000003.tmp"),
    path.join(imports, "upload-dddddddd-0000-0000-0000-000000000001.tmp"),
    path.join(packs, "upload-dddddddd-0000-0000-0000-000000000002.tmp"),
    // An import's upload in pieces, and its record.
    path.join(imports, "upload-aaaaaaaa-dddddddd-0000-0000-0000-000000000004.tmp"),
    path.join(imports, "upload-aaaaaaaa-dddddddd-0000-0000-0000-000000000004.json"),
    // A modpack's upload in pieces, and its record.
    path.join(packs, "upload-aaaaaaaa-dddddddd-0000-0000-0000-000000000005.tmp"),
    path.join(packs, "upload-aaaaaaaa-dddddddd-0000-0000-0000-000000000005.json"),
  ];
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const file of old) {
    await writeFile(file, "x");
    await utimes(file, twoDaysAgo, twoDaysAgo);
  }
}

const gone = async (file: string) =>
  stat(file).then(
    () => false,
    () => true,
  );

describe("staged uploads", () => {
  it("are swept from the import folder, the modpack folder and the folder of uploads in pieces", async () => {
    await seedOld();
    const { sweepStagedUploads } = await import("@/lib/services/staged-uploads");

    expect(await sweepStagedUploads()).toBe(7);

    for (const file of old) expect(await gone(file)).toBe(true);
  });

  it("leave the backups imported long ago where they are, beside them in the import folder", async () => {
    await seedOld();
    const backup = path.join(root, "backup", "imports", "1700000000000-world.tar.gz");
    await writeFile(backup, "x");
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(backup, longAgo, longAgo);
    const { sweepStagedUploads } = await import("@/lib/services/staged-uploads");

    await sweepStagedUploads();

    expect(await gone(backup)).toBe(false);
  });

  it("are swept when the panel starts and once an hour after that", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await seedOld();
      const { scheduleStagedUploadSweep } = await import("@/lib/services/staged-uploads");

      const stop = scheduleStagedUploadSweep();
      await vi.waitFor(async () => expect(await gone(old[0])).toBe(true));

      await seedOld();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await vi.waitFor(async () => expect(await gone(old[2])).toBe(true));
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
