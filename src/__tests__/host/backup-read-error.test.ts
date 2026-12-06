import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

// A file that cannot be read to the end ends the backup it is in: the backup
// fails with a plain message naming the file, and no archive is left. A file
// that is gone, or is a link, is still left out without a word.

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (...args: Parameters<typeof real.open>) => {
    if (String(args[0]).endsWith("denied.dat")) {
      throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES", syscall: "open" });
    }
    const handle = await real.open(...args);
    if (String(args[0]).endsWith("broken.dat")) {
      handle.createReadStream = (() => {
        let sent = false;
        return new Readable({
          read() {
            if (!sent) {
              sent = true;
              this.push(Buffer.alloc(1024, 1));
            } else {
              this.destroy(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
            }
          },
        });
      }) as never;
    }
    return handle;
  }) as typeof real.open;
  return { ...real, open, default: { ...real, open } };
});

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createLocalHost } from "@/host/local";
import type { Host, ServerRef } from "@/host/types";

let root: string;
let dataDir: string;
let backupDir: string;
let host: Host;
const SERVER: ServerRef = { id: "65f000000000000000000301", projectKey: "proj", identifier: "mc" };

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-read-error-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  const dir = path.join(dataDir, "proj-mc", "world");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "level.dat"), "level");
  await writeFile(path.join(dir, "broken.dat"), "x".repeat(200_000));
  const dirOf = (projectKey: string, identifier: string) => path.join(dataDir, `${projectKey}-${identifier}`);
  host = createLocalHost({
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
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a backup the host makes in its own process, of a file it may not open", () => {
  it("fails with the file named, and leaves no archive", async () => {
    const dir = path.join(dataDir, "proj-mc", "config");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "denied.dat"), "x");

    try {
      await expect(
        host.backups.create(SERVER, { filename: "denied.tar.gz", components: ["config"] }),
      ).rejects.toThrow("Could not read config/denied.dat: EACCES");
      expect(await readdir(path.join(backupDir, SERVER.id)).catch(() => [])).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a backup the host makes in its own process", () => {
  it("fails with the file it could not read, and leaves no archive", async () => {
    await expect(
      host.backups.create(SERVER, { filename: "direct.tar.gz", components: ["world"] }),
    ).rejects.toThrow("Could not read world/broken.dat: EIO: i/o error, read");

    expect(await readdir(path.join(backupDir, SERVER.id)).catch(() => [])).toEqual([]);
  });
});
