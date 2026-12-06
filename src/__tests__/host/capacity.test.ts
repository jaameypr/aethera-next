import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createLocalHost } from "@/host/local";

// What a host has room for: memory, cores, and the free space of its data
// and backup directory. The node list shows it as last reported.

let root: string;
let before: Record<string, string | undefined>;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-capacity-"));
  before = { data: process.env.AETHERA_DATA_DIR, backup: process.env.AETHERA_BACKUP_DIR };
});

afterAll(async () => {
  for (const [key, name] of [["data", "AETHERA_DATA_DIR"], ["backup", "AETHERA_BACKUP_DIR"]] as const) {
    if (before[key] === undefined) delete process.env[name];
    else process.env[name] = before[key];
  }
  await rm(root, { recursive: true, force: true });
});

describe("the local host's capacity", () => {
  it("names memory, cores and the free space of both directories", async () => {
    process.env.AETHERA_DATA_DIR = path.join(root, "run");
    process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
    await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
    await mkdir(process.env.AETHERA_BACKUP_DIR, { recursive: true });

    const capacity = await createLocalHost().system.capacity();

    expect(capacity.memory.total).toBe(os.totalmem());
    expect(capacity.memory.free).toBeGreaterThan(0);
    expect(capacity.cores).toBeGreaterThanOrEqual(1);
    for (const dir of [capacity.disk.data, capacity.disk.backup]) {
      expect(dir).not.toBeNull();
      expect(dir!.total).toBeGreaterThan(0);
      expect(dir!.free).toBeGreaterThan(0);
      expect(dir!.free).toBeLessThanOrEqual(dir!.total);
    }
  });

  it("says nothing of a directory that is not there", async () => {
    process.env.AETHERA_DATA_DIR = path.join(root, "missing-run");
    process.env.AETHERA_BACKUP_DIR = path.join(root, "missing-backup");

    const capacity = await createLocalHost().system.capacity();

    expect(capacity.disk.data).toBeNull();
    expect(capacity.disk.backup).toBeNull();
  });
});
