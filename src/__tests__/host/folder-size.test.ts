import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";

// The size of a folder counts what is in it: a link is counted as the link it
// is (nothing), never what it points to, wherever it stands.

let root: string;
let outside: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-size-"));
  outside = path.join(root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "big.bin"), Buffer.alloc(100_000));
  const server = path.join(root, "run", "proj-mc");
  await mkdir(path.join(server, "world"), { recursive: true });
  await writeFile(path.join(server, "world", "level.dat"), Buffer.alloc(1_000));
  await writeFile(path.join(server, "server.properties"), Buffer.alloc(10));
  await symlink(path.join(outside, "big.bin"), path.join(server, "linked-file.bin"), "file");
  await symlink(outside, path.join(server, "world", "linked-folder"), "dir");
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
});

afterAll(async () => {
  delete process.env.AETHERA_DATA_DIR;
  await rm(root, { recursive: true, force: true });
});

describe("the size of a folder", () => {
  it("of a server counts its own files and no link's target", async () => {
    const { getServerDirSize } = await import("@/host/local/storage");

    expect(await getServerDirSize("proj", "mc")).toBe(1_010);
  });

  it("of the data directory counts no link's target either", async () => {
    const { dirSize } = await import("@/host/local/system");

    expect(await dirSize(path.join(root, "run"))).toBe(1_010);
  });

  it("is 0 for a folder that is not there", async () => {
    const { dirSize } = await import("@/host/local/system");

    expect(await dirSize(path.join(root, "nothing"))).toBe(0);
  });
});

describe("the way the host reaches files", () => {
  it("is refused on Linux without /proc/self/fd, never by name there", async () => {
    const { fileAccessMode } = await import("@/host/local/contained-file");

    expect(fileAccessMode("linux", true, true)).toBe("anchored");
    expect(fileAccessMode("linux", false, true)).toBe("refused");
    expect(fileAccessMode("linux", true, false)).toBe("refused");
    expect(fileAccessMode("win32", false, false)).toBe("named");
    expect(fileAccessMode("darwin", false, true)).toBe("named");
  });
});
