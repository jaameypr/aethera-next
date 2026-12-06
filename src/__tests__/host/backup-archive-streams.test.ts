import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createLocalHost } from "@/host/local";
import { guardHost } from "@/host/guard";
import { isRestoreCopyLocation, restoreCopyLocation } from "@/host/paths";
import type { Host } from "@/host/types";

// An archive as a stream, both ways: what a download, a share and a copy to
// another host read, and what a host takes from another. A received archive
// is put in place only whole, never over one that is there; a copy on its
// way into a restore lies in a folder of its own and is swept when old.

const SERVER = "65f000000000000000000abc";
let root: string;
let backupDir: string;
let host: Host;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-archive-streams-"));
  backupDir = path.join(root, "backup");
  await mkdir(path.join(backupDir, SERVER), { recursive: true });
  const dataDir = path.join(root, "run");
  host = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => dataDir,
      getBackupDir: () => backupDir,
      getUploadDir: () => path.join(root, "upload"),
      getServerDataPath: (p, i) => path.join(dataDir, `${p}-${i}`),
      resolveServerDataPath: async (p, i) => path.join(dataDir, `${p}-${i}`),
      ensureServerDir: async () => {},
      deleteServerDir: async () => {},
      getServerDirSize: async () => 0,
    },
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

function streamOf(data: Uint8Array, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= data.byteLength) return controller.close();
      controller.enqueue(data.slice(at, at + chunk));
      at += chunk;
    },
  });
}

describe("an archive opened as a stream", () => {
  it("gives its bytes and its size", async () => {
    const data = randomBytes(300 * 1024);
    await writeFile(path.join(backupDir, SERVER, "open.tar.gz"), data);
    const opened = await host.backups.open(`${SERVER}/open.tar.gz`);
    expect(opened.size).toBe(data.byteLength);
    expect((await bytesOf(opened.stream)).equals(data)).toBe(true);
  });

  it("gives an empty archive as an empty stream", async () => {
    await writeFile(path.join(backupDir, SERVER, "empty.tar.gz"), "");
    const opened = await host.backups.open(`${SERVER}/empty.tar.gz`);
    expect(opened.size).toBe(0);
    expect((await bytesOf(opened.stream)).byteLength).toBe(0);
  });

  it("is not found when there is none", async () => {
    await expect(host.backups.open(`${SERVER}/none.tar.gz`)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("is refused outside the backup folder", async () => {
    await expect(host.backups.open("../outside.tar.gz")).rejects.toMatchObject({ code: "OUTSIDE_SERVER_DIR" });
  });
});

describe("an archive received as a stream", () => {
  it("is put in place whole, with its size", async () => {
    const data = randomBytes(200 * 1024 + 7);
    const archive = await host.backups.receive(`${SERVER}/in.tar.gz`, streamOf(data), { size: data.byteLength });
    expect(archive).toEqual({ location: `${SERVER}/in.tar.gz`, size: data.byteLength });
    expect((await readFile(path.join(backupDir, SERVER, "in.tar.gz"))).equals(data)).toBe(true);
  });

  it("makes the folder it goes into", async () => {
    const other = "65f000000000000000000def";
    await host.backups.receive(`${other}/new.tar.gz`, streamOf(Buffer.from("abc")));
    expect(await readFile(path.join(backupDir, other, "new.tar.gz"), "utf-8")).toBe("abc");
  });

  it("leaves nothing when it is not the size it was said to be", async () => {
    await expect(
      host.backups.receive(`${SERVER}/short.tar.gz`, streamOf(Buffer.from("abc")), { size: 4 }),
    ).rejects.toThrow(/size/);
    await expect(
      host.backups.receive(`${SERVER}/long.tar.gz`, streamOf(Buffer.from("abcde")), { size: 4 }),
    ).rejects.toThrow(/size/);
    const left = await readdir(path.join(backupDir, SERVER));
    expect(left.filter((name) => name.startsWith("short") || name.startsWith("long") || name.endsWith(".part"))).toEqual([]);
  });

  it("leaves nothing when its stream fails", async () => {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("abc"));
        controller.error(new Error("cut"));
      },
    });
    await expect(host.backups.receive(`${SERVER}/broken.tar.gz`, failing)).rejects.toThrow(/cut/);
    const left = await readdir(path.join(backupDir, SERVER));
    expect(left.filter((name) => name.startsWith("broken") || name.endsWith(".part"))).toEqual([]);
  });

  it("never goes over an archive that is there", async () => {
    await writeFile(path.join(backupDir, SERVER, "kept.tar.gz"), "the old one");
    await expect(host.backups.receive(`${SERVER}/kept.tar.gz`, streamOf(Buffer.from("new")))).rejects.toMatchObject({
      code: "REFUSED",
    });
    expect(await readFile(path.join(backupDir, SERVER, "kept.tar.gz"), "utf-8")).toBe("the old one");
    const left = await readdir(path.join(backupDir, SERVER));
    expect(left.filter((name) => name.endsWith(".part"))).toEqual([]);
  });
});

describe("an archive that would not fit", () => {
  it("is refused before anything of it arrives, with what it needs and what is free", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(8));
      },
    });
    const huge = 2 ** 50;
    await expect(host.backups.receive(`${SERVER}/huge.tar.gz`, stream, { size: huge })).rejects.toMatchObject({
      code: "REFUSED",
      message: expect.stringMatching(/not enough free space/i),
    });
    expect(pulled).toBeLessThanOrEqual(1);
    expect((await readdir(path.join(backupDir, SERVER))).filter((n) => n.includes("huge") || n.endsWith(".part"))).toEqual([]);
  });
});

describe("a copy that never ended", () => {
  it("is swept from a server's folder and the restore copies when it is older than the age given", async () => {
    const old = path.join(backupDir, SERVER, ".aethera-0123456789abcdef.part");
    const oldCopy = path.join(backupDir, "restores", ".aethera-fedcba9876543210.part");
    const fresh = path.join(backupDir, SERVER, ".aethera-00000000000000aa.part");
    const kept = path.join(backupDir, SERVER, "not-a-part.tar.gz");
    await mkdir(path.dirname(oldCopy), { recursive: true });
    for (const file of [old, oldCopy, fresh, kept]) await writeFile(file, "x");
    const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    for (const file of [old, oldCopy, kept]) await utimes(file, longAgo, longAgo);

    await host.backups.sweepStaged(24 * 60 * 60_000);

    const left = [...(await readdir(path.join(backupDir, SERVER))), ...(await readdir(path.join(backupDir, "restores")))];
    expect(left).not.toContain(".aethera-0123456789abcdef.part");
    expect(left).not.toContain(".aethera-fedcba9876543210.part");
    expect(left).toContain(".aethera-00000000000000aa.part");
    expect(left).toContain("not-a-part.tar.gz");
  });
});

describe("a copy on its way into a restore", () => {
  it("has a place of its own, a new one each time", () => {
    const a = restoreCopyLocation();
    const b = restoreCopyLocation();
    expect(a).toMatch(/^restores\/[0-9a-f-]{36}\.tar\.gz$/);
    expect(a).not.toBe(b);
    expect(isRestoreCopyLocation(a)).toBe(true);
    expect(isRestoreCopyLocation("restores/x.tar.gz")).toBe(false);
    expect(isRestoreCopyLocation(`${SERVER}/a.tar.gz`)).toBe(false);
  });

  it("is received, opened and removed there", async () => {
    const where = restoreCopyLocation();
    await host.backups.receive(where, streamOf(Buffer.from("copy")));
    expect((await bytesOf((await host.backups.open(where)).stream)).toString()).toBe("copy");
    await host.backups.remove(where);
    await expect(stat(path.join(backupDir, where))).rejects.toThrow();
  });

  it("is swept when it is older than the age given, and nothing else is", async () => {
    const old = restoreCopyLocation();
    const fresh = restoreCopyLocation();
    await host.backups.receive(old, streamOf(Buffer.from("old")));
    await host.backups.receive(fresh, streamOf(Buffer.from("fresh")));
    await writeFile(path.join(backupDir, SERVER, "archive.tar.gz"), "an archive");
    const longAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    await utimes(path.join(backupDir, old), longAgo, longAgo);
    await utimes(path.join(backupDir, SERVER, "archive.tar.gz"), longAgo, longAgo);

    expect(await host.backups.sweepStaged(24 * 3600 * 1000)).toBe(1);
    await expect(stat(path.join(backupDir, old))).rejects.toThrow();
    expect(await readFile(path.join(backupDir, fresh), "utf-8")).toBe("fresh");
    expect(await readFile(path.join(backupDir, SERVER, "archive.tar.gz"), "utf-8")).toBe("an archive");
  });
});

describe("a guarded host's archive streams", () => {
  it("opens only an archive of a server, an import or a restore copy", async () => {
    const guarded = guardHost(host);
    await writeFile(path.join(backupDir, SERVER, "g.tar.gz"), "g");
    expect((await guarded.backups.open(`${SERVER}/g.tar.gz`)).size).toBe(1);
    for (const where of ["../x.tar.gz", "restores/../x.tar.gz", "restores/x.tar.gz", `${SERVER}/upload-x.tmp`, "x/y/z"]) {
      await expect(guarded.backups.open(where)).rejects.toMatchObject({ code: "REFUSED" });
    }
  });

  it("receives only into a server's archive or a restore copy, never an import", async () => {
    const guarded = guardHost(host);
    for (const where of [
      "imports/x.tar.gz",
      `${SERVER}/x.zip`,
      `${SERVER}/.hidden.tar.gz`,
      `${SERVER}/download-1-a`,
      "restores/not-a-uuid.tar.gz",
      "nothex/x.tar.gz",
    ]) {
      await expect(guarded.backups.receive(where, streamOf(Buffer.from("x")))).rejects.toMatchObject({ code: "REFUSED" });
    }
    await expect(
      guarded.backups.receive(`${SERVER}/sized.tar.gz`, streamOf(Buffer.from("x")), { size: -1 }),
    ).rejects.toMatchObject({ code: "REFUSED" });
    const archive = await guarded.backups.receive(restoreCopyLocation(), streamOf(Buffer.from("ok")), { size: 2 });
    expect(archive.size).toBe(2);
  });

  it("restores from a restore copy", async () => {
    const guarded = guardHost(host);
    const where = restoreCopyLocation();
    // The location passes the guard; the archive itself is not one, so the unpacking fails there.
    await host.backups.receive(where, streamOf(Buffer.from("not an archive")));
    await expect(
      guarded.backups.restore({ id: SERVER, projectKey: "proj", identifier: "mc" }, where),
    ).rejects.not.toMatchObject({ code: "REFUSED" });
  });
});
