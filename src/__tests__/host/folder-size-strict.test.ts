import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";

// The size of a server's folder bounds its backups. A folder that cannot be
// read all the way makes that size unknown, and the backup is refused; it is
// never counted short. Where a size is only shown, what cannot be read is
// left out.

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = (async (...args: Parameters<typeof real.readdir>) => {
    // On Linux a folder is listed through its handle (/proc/self/fd/N): what
    // counts is which folder that really is.
    const listed = await real.realpath(String(args[0])).catch(() => String(args[0]));
    if (path.basename(listed) === "locked") {
      throw Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" });
    }
    return real.readdir(...args);
  }) as typeof real.readdir;
  return { ...real, readdir, default: { ...real, readdir } };
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-size-strict-"));
  process.env.AETHERA_DATA_DIR = root;
  await mkdir(path.join(root, "proj-mc", "world", "locked"), { recursive: true });
  await writeFile(path.join(root, "proj-mc", "world", "locked", "big.dat"), Buffer.alloc(1000));
  await writeFile(path.join(root, "proj-mc", "server.properties"), Buffer.alloc(10));
});

afterAll(async () => {
  delete process.env.AETHERA_DATA_DIR;
  await rm(root, { recursive: true, force: true });
});

describe("the size of a server's folder", () => {
  it("is refused when a folder in it cannot be read", async () => {
    const storage = await import("@/host/local/storage");

    await expect(storage.getServerDirSize("proj", "mc")).rejects.toThrow(/EACCES/);
  });

  it("is 0 for a server whose folder is not there yet", async () => {
    const storage = await import("@/host/local/storage");

    expect(await storage.getServerDirSize("proj", "none")).toBe(0);
  });

  it("where it is only shown, leaves out what cannot be read", async () => {
    const { dirSize } = await import("@/host/local/system");

    expect(await dirSize(root)).toBe(10);
  });
});
