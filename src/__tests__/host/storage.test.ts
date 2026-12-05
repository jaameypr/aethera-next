import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import * as storage from "@/host/local/storage";

// The directories of this machine, on a throwaway data directory.

let root: string;
let before: string | undefined;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-storage-"));
  before = process.env.AETHERA_DATA_DIR;
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
});

afterAll(async () => {
  if (before === undefined) delete process.env.AETHERA_DATA_DIR;
  else process.env.AETHERA_DATA_DIR = before;
  await rm(root, { recursive: true, force: true });
});

describe("the size of a server's folder", () => {
  it("is the bytes of the files in it, at any depth", async () => {
    const dir = path.join(root, "run", "proj-sized");
    await mkdir(path.join(dir, "world", "region"), { recursive: true });
    await writeFile(path.join(dir, "server.properties"), "x".repeat(10));
    await writeFile(path.join(dir, "world", "region", "r.mca"), "x".repeat(300));

    expect(await storage.getServerDirSize("proj", "sized")).toBe(310);
  });

  it("is nothing for a folder that is not there", async () => {
    expect(await storage.getServerDirSize("proj", "nowhere")).toBe(0);
  });

  // Anything in a server's folder may be a link to somewhere else on the host.
  it("counts a link as the name it is, not as what it points to", async () => {
    const dir = path.join(root, "run", "proj-linked");
    const outside = path.join(root, "elsewhere");
    await mkdir(dir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(dir, "a.txt"), "x".repeat(10));
    await writeFile(path.join(outside, "big.bin"), "x".repeat(50_000));
    await symlink(path.join(outside, "big.bin"), path.join(dir, "link.bin"), "file");
    await symlink(outside, path.join(dir, "linked"), "dir");

    const size = await storage.getServerDirSize("proj", "linked");

    expect(size).toBeGreaterThanOrEqual(10);
    expect(size).toBeLessThan(5_000);
  });
});
