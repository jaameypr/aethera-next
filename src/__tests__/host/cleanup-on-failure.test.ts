import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";

const seen = vi.hoisted(() => ({
  readStreams: [] as { file: string; stream: { destroyed: boolean } }[],
  handles: [] as { file: string; handle: { fd: number } }[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const createReadStream = ((...args: Parameters<typeof real.createReadStream>) => {
    const stream = real.createReadStream(...args);
    seen.readStreams.push({ file: String(args[0]), stream });
    return stream;
  }) as typeof real.createReadStream;
  return { ...real, createReadStream, default: { ...real, createReadStream } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (...args: Parameters<typeof real.open>) => {
    const handle = await real.open(...args);
    seen.handles.push({ file: String(args[0]), handle });
    return handle;
  }) as typeof real.open;
  return { ...real, open, default: { ...real, open } };
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createLocalHost } from "@/host/local";
import { removeInside, sizeInside } from "@/host/local/contained-file";
import type { Host, ServerRef } from "@/host/types";

// What fails or is given up ends cleanly: no file stays open (on Windows an
// open file cannot be renamed, which is what these tests look at), no promise
// stays waiting, and a folder nested too deeply ends in an error instead of
// in too many open folders.

let root: string;
let dataDir: string;
let backupDir: string;
let host: Host;
const SERVER: ServerRef = { id: "65f000000000000000000501", projectKey: "proj", identifier: "mc" };

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-cleanup-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  await mkdir(path.join(dataDir, "proj-mc", "world"), { recursive: true });
  await writeFile(path.join(dataDir, "proj-mc", "world", "big.dat"), Buffer.alloc(8 * 1024 * 1024, 7));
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

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a restore that fails", () => {
  it("lets go of the archive it was reading", async () => {
    const archive = path.join(backupDir, SERVER.id, "broken.tar.gz");
    await mkdir(path.dirname(archive), { recursive: true });
    await writeFile(archive, Buffer.alloc(4 * 1024 * 1024, 1));

    seen.readStreams.length = 0;

    await expect(host.backups.restore(SERVER, `${SERVER.id}/broken.tar.gz`)).rejects.toThrow();
    await settle();

    const read = seen.readStreams.filter((s) => s.file.endsWith("broken.tar.gz"));
    expect(read).toHaveLength(1);
    expect(read[0].stream.destroyed).toBe(true);
  });
});

describe("a zip download that the client gives up", () => {
  it("lets go of the file it was reading", async () => {
    seen.handles.length = 0;
    const download = await host.files.downloadZip(SERVER, "world");
    const reader = download.stream.getReader();
    await reader.read();

    await reader.cancel();
    await settle(500);

    const opened = seen.handles.filter((h) => h.file.endsWith("big.dat"));
    expect(opened.length).toBeGreaterThan(0);
    // A closed handle has no file descriptor any more.
    expect(opened.every((h) => h.handle.fd === -1)).toBe(true);
  });
});

describe.skipIf(process.platform !== "linux")("a folder nested very deeply", () => {
  it("ends its removal in an error, and its size counts what is not too deep", async () => {
    const top = path.join(root, "deep");
    let dir = top;
    for (let i = 0; i < 150; i++) dir = path.join(dir, "d");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "bottom.txt"), "x");
    await writeFile(path.join(top, "top.txt"), "xy");

    expect(await sizeInside(top)).toBe(2);
    // A server's size bounds its backups: there a tree too deep to measure
    // is refused, not counted short.
    await expect(sizeInside(top, { tooDeep: "fail" })).rejects.toThrow(/nested too deeply/);
    await expect(removeInside(top, [])).rejects.toThrow(/nested too deeply/);
  });
});
