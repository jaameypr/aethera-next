import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";

// The backup worker reaches a server's files by name. Names can be swapped
// while it works (a plugin can replace a folder by a link and back), so what
// it opened is checked to be the file it meant: on Linux by where the open
// file itself is (/proc/self/fd), which no swap of a name can change.

const worker = createRequire(import.meta.url)(
  path.resolve(__dirname, "../../../scripts/backup-worker.js"),
) as {
  assertOpenedIs: (handle: import("node:fs/promises").FileHandle, file: string, seen?: unknown) => Promise<void>;
};

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-opened-"));
  root = await (await import("node:fs/promises")).realpath(root);
  await mkdir(path.join(root, "server", "world"), { recursive: true });
  await mkdir(path.join(root, "other", "world"), { recursive: true });
  await writeFile(path.join(root, "server", "world", "level.dat"), "mine");
  await writeFile(path.join(root, "other", "world", "level.dat"), "someone else's");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("a file the worker opened", () => {
  it("is taken when it is the file that was meant", async () => {
    const file = path.join(root, "server", "world", "level.dat");
    const handle = await open(file, "r");
    try {
      await expect(worker.assertOpenedIs(handle, file, await lstat(file, { bigint: true }))).resolves.toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it("is refused when it was reached through a name that looked right only before and after", async () => {
    // As if `world` had been a link to the other server's folder at the
    // moment of opening: the names look right, the open file is elsewhere.
    const meant = path.join(root, "server", "world", "level.dat");
    const reached = path.join(root, "other", "world", "level.dat");
    const handle = await open(reached, "r");
    try {
      await expect(
        worker.assertOpenedIs(handle, meant, await lstat(reached, { bigint: true })),
      ).rejects.toThrow("Not a plain file in the server's folder");
    } finally {
      await handle.close();
    }
  });
});
