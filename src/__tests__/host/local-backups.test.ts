import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createGunzip, createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { createLocalHost } from "@/host/local";
import { promisedBy, promisedOn } from "@/host/local/disk-room";
import { claimRoomFor, claimsFolder } from "@/host/local/room-claims";
import type { BackupProgress, Host, ServerRef } from "@/host/types";

// The local host's backups on throwaway data and backup directories: an
// archive is named by where it is inside the backup directory, and nothing
// outside that directory or the server's folder is ever touched.

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

/** The user the uploads of these tests belong to. */
const OWNER = "65f00000000000000000a0a0";

let root: string;
let dataDir: string;
let backupDir: string;
let host: Host;
let counter = 0;
let workerScriptBefore: string | undefined;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-host-backups-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  await mkdir(dataDir, { recursive: true });

  const dirOf = (projectKey: string, identifier: string) =>
    path.join(dataDir, `${projectKey}-${identifier}`);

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

  workerScriptBefore = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
});

afterAll(async () => {
  if (workerScriptBefore === undefined) delete process.env.AETHERA_WORKER_SCRIPT;
  else process.env.AETHERA_WORKER_SCRIPT = workerScriptBefore;
  await rm(root, { recursive: true, force: true });
});

async function seedServer(files: Record<string, string>) {
  const n = ++counter;
  const server: ServerRef = {
    id: `65f0000000000000000001${String(n).padStart(2, "0")}`,
    projectKey: "proj",
    identifier: `mc-${n}`,
  };
  const dir = path.join(dataDir, `proj-${server.identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }
  return {
    server,
    dir,
    content: (file: string) => readFile(path.join(dir, file), "utf-8"),
    exists: (file: string) => exists(path.join(dir, file)),
  };
}

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

/** A .zip whose one entry's compressed data is broken. */
async function writeBrokenZip(file: string): Promise<void> {
  const archiver = (await import("archiver")).default;
  await mkdir(path.dirname(file), { recursive: true });
  const archive = archiver("zip");
  const done = pipeline(archive, createWriteStream(file));
  archive.append("level data ".repeat(20_000), { name: "world/level.dat" });
  await archive.finalize();
  await done;
  const bytes = await readFile(file);
  // The entry's data starts after its 30-byte header and its name.
  const start = 30 + "world/level.dat".length;
  for (let i = start + 20; i < start + 60; i++) bytes[i] = 0xff;
  await writeFile(file, bytes);
}

async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function readTarGz(file: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        if (header.type === "file") entries[header.name] = Buffer.concat(chunks).toString("utf-8");
        next();
      });
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(file).pipe(createGunzip()).pipe(extract);
  });
  return entries;
}

async function codeOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "nothing thrown";
}

/** A file outside the backup directory, and the ways one might try to name it. */
async function outsideArchive() {
  const file = path.join(root, `outside-${++counter}.tar.gz`);
  await writeTarGz(file, { "world/level.dat": "theirs" });
  return {
    file,
    names: [`../${path.basename(file)}`, `x/../../${path.basename(file)}`, file],
  };
}

describe("a backup the host creates", () => {
  it("is an archive in the server's backup folder, named by where it is", async () => {
    const s = await seedServer({
      "world/level.dat": "level",
      "server.properties": "motd=Hi",
      "config/a.toml": "a = 1",
      "mods/a.jar": "mod",
    });

    const archive = await host.backups.create(s.server, {
      filename: "one.tar.gz",
      components: ["world", "config"],
    });

    const file = path.join(backupDir, s.server.id, "one.tar.gz");
    expect(archive).toEqual({
      location: `${s.server.id}/one.tar.gz`,
      size: (await stat(file)).size,
    });
    // Forward slashes in the archive, on every system.
    expect(await readTarGz(file)).toEqual({
      "world/level.dat": "level",
      "server.properties": "motd=Hi",
      "config/a.toml": "a = 1",
    });
  });

  it.each(["../escaped.tar.gz", "a/b.tar.gz", "..", ""])(
    "cannot be given the file name %j",
    async (filename) => {
      const s = await seedServer({ "world/level.dat": "level" });

      expect(await codeOf(host.backups.create(s.server, { filename, components: ["world"] }))).toBe(
        "INVALID_NAME",
      );
      expect(await exists(path.join(backupDir, "escaped.tar.gz"))).toBe(false);
    },
  );

  it("is refused for a server reference that is not made of plain names", async () => {
    const s = await seedServer({ "world/level.dat": "level" });

    for (const server of [
      { ...s.server, id: "../outside" },
      { ...s.server, projectKey: ".." },
      { ...s.server, identifier: "a/b" },
    ]) {
      expect(
        await codeOf(host.backups.create(server, { filename: "x.tar.gz", components: ["world"] })),
      ).toBe("INVALID_SERVER_REF");
    }
    expect(await exists(path.join(root, "outside"))).toBe(false);
  });

  it("holds only components the host knows", async () => {
    const s = await seedServer({ "world/level.dat": "level" });

    expect(
      await codeOf(
        host.backups.create(s.server, {
          filename: "x.tar.gz",
          components: ["world", "../../etc" as never],
        }),
      ),
    ).toBe("INVALID_NAME");
  });
});

describe("an archive in the backup directory", () => {
  it("is restored into the server's folder, whole or by component", async () => {
    const s = await seedServer({ "world/level.dat": "new" });
    const location = `${s.server.id}/r.tar.gz`;
    await writeTarGz(path.join(backupDir, location), {
      "world/level.dat": "old",
      "mods/a.jar": "mod",
    });

    await host.backups.restore(s.server, location, ["world"]);
    expect(await s.content("world/level.dat")).toBe("old");
    expect(await s.exists("mods/a.jar")).toBe(false);

    await host.backups.restore(s.server, location);
    expect(await s.content("mods/a.jar")).toBe("mod");
  });

  it("restores by component what an entry's name leads to, not how it starts", async () => {
    const s = await seedServer({ "world/level.dat": "new" });
    const location = `${s.server.id}/names.tar.gz`;
    await writeTarGz(path.join(backupDir, location), {
      "world/../plugins/x.jar": "not world",
      "./world/level.dat": "old",
      "world/./region/r.mca": "region",
    });

    await host.backups.restore(s.server, location, ["world"]);

    expect(await s.content("world/level.dat")).toBe("old");
    expect(await s.content("world/region/r.mca")).toBe("region");
    expect(await s.exists("plugins/x.jar")).toBe(false);
  });

  it("names at most 10000 files, says so when it left names out, and counts them all", async () => {
    const location = "imports/many.tar.gz";
    const entries: Record<string, string> = {};
    for (let i = 0; i < 10_005; i++) entries[`world/region/r.${i}.mca`] = "x";
    await writeTarGz(path.join(backupDir, location), entries);

    const described = await host.backups.analyse(location);

    expect(described.components.world).toHaveLength(10_000);
    expect(described.truncated).toBe(true);
    expect(described.totalFiles).toBe(10_005);
  }, 60_000);

  it("describes an archive by what its entries' names lead to", async () => {
    const location = "imports/names.tar.gz";
    await writeTarGz(path.join(backupDir, location), {
      "./world/level.dat": "1",
      "world/../plugins/a.jar": "2",
      "../outside.txt": "3",
    });

    const described = await host.backups.analyse(location);

    expect(described.components.world).toEqual(["world/level.dat"]);
    expect(described.components.plugins).toEqual(["plugins/a.jar"]);
  });

  it("is described, measured and read in pieces", async () => {
    const location = "imports/described.tar.gz";
    const file = path.join(backupDir, location);
    await writeTarGz(file, { "world/level.dat": "12345", "plugins/a.jar": "123", "eula.txt": "1" });
    const bytes = await readFile(file);

    expect(await host.backups.analyse(location)).toEqual({
      components: {
        world: ["world/level.dat"],
        config: [],
        mods: [],
        plugins: ["plugins/a.jar"],
        datapacks: [],
      },
      truncated: false,
      totalFiles: 3,
      totalSize: 9,
    });
    expect(await host.backups.size(location)).toBe(bytes.length);

    const first = await host.backups.read(location, 0, 10);
    const rest = await host.backups.read(location, 10, bytes.length);
    expect(Buffer.from(first)).toEqual(bytes.subarray(0, 10));
    expect(Buffer.from(rest)).toEqual(bytes.subarray(10));
  });

  it("is removed, and removing what is gone is not an error", async () => {
    const location = "imports/gone.tar.gz";
    await writeTarGz(path.join(backupDir, location), { "world/level.dat": "x" });

    await host.backups.remove(location);
    await host.backups.remove(location);

    expect(await exists(path.join(backupDir, location))).toBe(false);
    expect(await host.backups.size(location)).toBeNull();
  });

  it("is the only kind of file a call can name", async () => {
    const s = await seedServer({ "world/level.dat": "mine" });
    const outside = await outsideArchive();

    for (const name of outside.names) {
      expect(await codeOf(host.backups.restore(s.server, name))).toBe("OUTSIDE_SERVER_DIR");
      expect(await codeOf(host.backups.remove(name))).toBe("OUTSIDE_SERVER_DIR");
      expect(await codeOf(host.backups.analyse(name))).toBe("OUTSIDE_SERVER_DIR");
      expect(await codeOf(host.backups.size(name))).toBe("OUTSIDE_SERVER_DIR");
      expect(await codeOf(host.backups.read(name, 0, 10))).toBe("OUTSIDE_SERVER_DIR");
    }

    expect(await s.content("world/level.dat")).toBe("mine");
    expect(await exists(outside.file)).toBe(true);
  });

  it("cannot be the backup directory itself", async () => {
    await mkdir(backupDir, { recursive: true });

    for (const name of ["", ".", "imports/.."]) {
      expect(await codeOf(host.backups.remove(name))).toBe("OUTSIDE_SERVER_DIR");
    }
    expect(await exists(backupDir)).toBe(true);
  });
});

describe("an archive that is uploaded", () => {
  const UPLOAD = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("can arrive as one stream, a download of a user's, and is the user's in the import folder until it is removed", async () => {
    const id = randomUUID();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });

    const { staged } = await host.backups.stageStream(stream, { owner: OWNER, id, size: 3 });

    expect(staged).toBe(`imports/download-${OWNER}-${id}`);
    expect([...(await readFile(path.join(backupDir, staged)))]).toEqual([1, 2, 3]);
    expect(await host.backups.stagedDownloads(OWNER)).toEqual([{ id, size: 3 }]);
    expect(await host.backups.stagedDownloads("65f00000000000000000b0b0")).toEqual([]);
    // An id is used once.
    await expect(
      host.backups.stageStream(new Blob([new Uint8Array(1)]).stream(), { owner: OWNER, id, size: 1 }),
    ).rejects.toBeTruthy();
    expect([...(await readFile(path.join(backupDir, staged)))]).toEqual([1, 2, 3]);

    await host.backups.removeStaged(staged);
    expect(await exists(path.join(backupDir, staged))).toBe(false);
    expect(await host.backups.stagedDownloads(OWNER)).toEqual([]);
    await host.backups.removeStaged(staged);
  });

  it("from a download is refused when the disk has not room for the size it says, and nothing of it is read", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1));
      },
    });

    await expect(
      host.backups.stageStream(stream, { owner: OWNER, id: randomUUID(), size: 2 ** 52 }),
    ).rejects.toMatchObject({ code: "REFUSED", message: expect.stringMatching(/^Not enough free space/) });
    expect(pulled).toBeLessThanOrEqual(1);
    expect(await host.backups.stagedDownloads(OWNER)).toEqual([]);
  });

  it.each([
    ["an owner that is no user", { owner: "../x", id: "0f8fad5b-d9cb-469f-a165-70867728950e", size: 1 }],
    ["an id in capitals", { owner: OWNER, id: "0F8FAD5B-D9CB-469F-A165-70867728950E", size: 1 }],
    ["an id that is no UUID", { owner: OWNER, id: "../../x", size: 1 }],
  ])("from a download is refused for %s, and the download is let go of", async (_what, by) => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(host.backups.stageStream(stream, by)).rejects.toBeTruthy();
    expect(cancelled).toBe(true);
    expect(await exists(path.join(backupDir, "imports", `download-${by.owner}-${by.id}`))).toBe(false);
    expect(await host.backups.stagedDownloads(OWNER)).toEqual([]);
  });

  it("from a download promises the rest of its size on its disk while it arrives, and nothing once it is there", async () => {
    const id = randomUUID();
    const imports = path.join(backupDir, "imports");
    let more = () => {};
    const waiting = new Promise<void>((resolve) => (more = resolve));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        sent++;
        if (sent === 1) return controller.enqueue(new Uint8Array(4));
        await waiting;
        controller.enqueue(new Uint8Array(6));
        controller.close();
      },
    });
    const before = await promisedOn(imports);
    const ownersBefore = await promisedBy(OWNER);

    const staging = host.backups.stageStream(stream, { owner: OWNER, id, size: 1000 });
    // What it said, less what has arrived.
    await vi.waitFor(async () => expect((await promisedOn(imports)) - before).toBe(996));
    // Among what its user has promised, beside the rests of their uploads.
    expect((await promisedBy(OWNER)) - ownersBefore).toBe(996);
    // Another folder of the same disk counts it too; the download's own claim, in a file every process reads, does not.
    expect((await promisedOn(dataDir)) - before).toBe(996);
    const claims = path.join(dataDir, ".room-claims");
    const [claim] = await readdir(claims);
    expect(claim).toMatch(/^claim-[a-f0-9-]{36}\.json$/);
    expect(await promisedOn(imports, path.join(claims, claim))).toBe(before);
    more();
    await staging;
    expect(await promisedOn(imports)).toBe(before);
    expect(await readdir(claims)).toEqual([]);
    await host.backups.removeStaged(`imports/download-${OWNER}-${id}`);
  });

  /** A user of these tests alone: nothing else of theirs is promised. */
  const DL_OWNER = "65f00000000000000000a0a1";

  /** Runs `work` with uploads of at most `max` bytes. */
  async function withUploadMax<T>(max: number, work: () => Promise<T>): Promise<T> {
    const was = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(max);
    try {
      return await work();
    } finally {
      if (was === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = was;
    }
  }

  it("from a download that said no size promises a step at a time as it arrives, not the most it may bring", async () => {
    // Uploads of at most 1600 bytes: a step is a sixteenth of that, 100.
    await withUploadMax(1600, async () => {
      const id = randomUUID();
      const imports = path.join(backupDir, "imports");
      await mkdir(imports, { recursive: true });
      const gates: Array<() => void> = [];
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent === 3) return controller.close();
          await new Promise<void>((resolve) => gates.push(resolve));
          sent++;
          controller.enqueue(new Uint8Array(300));
        },
      });
      const before = await promisedOn(imports);

      const staging = host.backups.stageStream(stream, { owner: DL_OWNER, id, size: 1600, grows: true });
      // Before a byte: one step, not 1600.
      await vi.waitFor(async () => expect((await promisedOn(imports)) - before).toBe(100));
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      gates.shift()!();
      // 300 arrived: promised up to 300 and a step, less what is written.
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      await vi.waitFor(async () => expect((await promisedOn(imports)) - before).toBe(100));
      gates.shift()!();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      gates.shift()!();

      await staging;
      expect((await stat(path.join(imports, `download-${DL_OWNER}-${id}`))).size).toBe(900);
      expect(await promisedOn(imports)).toBe(before);
      await host.backups.removeStaged(`imports/download-${DL_OWNER}-${id}`);
    });
  });

  it("from a download that said no size stops where it may not grow, and keeps nothing of it", async () => {
    await withUploadMax(1600, async () => {
      const id = randomUUID();
      // The user has promised 1500 elsewhere: the download may grow to 100 more.
      const other = await claimRoomFor({
        claims: claimsFolder(dataDir),
        dir: dataDir,
        bytes: 1500,
        what: "for the test",
        owner: DL_OWNER,
      });
      try {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(60));
          },
        });
        await expect(host.backups.stageStream(stream, { owner: DL_OWNER, id, size: 1600, grows: true })).rejects.toMatchObject({
          code: "REFUSED",
          reason: "UPLOADS_PROMISED",
        });
        expect(await host.backups.stagedDownloads(DL_OWNER)).toEqual([]);
      } finally {
        await other();
      }
      expect(await readdir(claimsFolder(dataDir))).toEqual([]);
    });
  });

  it("from a download is refused when its user has promised as much as one upload may hold, before a byte of it is read", async () => {
    await withUploadMax(1000, async () => {
      const other = await claimRoomFor({
        claims: claimsFolder(dataDir),
        dir: dataDir,
        bytes: 900,
        what: "for the test",
        owner: DL_OWNER,
      });
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1));
        },
      });
      try {
        await expect(
          host.backups.stageStream(stream, { owner: DL_OWNER, id: randomUUID(), size: 200 }),
        ).rejects.toMatchObject({ code: "REFUSED", reason: "UPLOADS_PROMISED" });
        expect(pulled).toBeLessThanOrEqual(1);
        expect(await host.backups.stagedDownloads(DL_OWNER)).toEqual([]);
        // Another user's download is theirs.
        const { staged } = await host.backups.stageStream(new Blob([new Uint8Array(200)]).stream(), {
          owner: "65f00000000000000000b0b0",
          id: randomUUID(),
          size: 200,
        });
        await host.backups.removeStaged(staged);
      } finally {
        await other();
      }
    });
  });

  it("from a download is refused once it brings more than it said", async () => {
    const id = randomUUID();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
        controller.enqueue(new Uint8Array(3));
        controller.close();
      },
    });
    await expect(host.backups.stageStream(stream, { owner: OWNER, id, size: 4 })).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(await host.backups.stagedDownloads(OWNER)).toEqual([]);
  });

  it("of a user is listed only for a user", async () => {
    await expect(host.backups.stagedDownloads("../x")).rejects.toMatchObject({ code: "INVALID_NAME" });
  });

  it("is removed as staged only when it is staged: never an imported archive, never outside the import folder", async () => {
    const imports = path.join(backupDir, "imports");
    await mkdir(imports, { recursive: true });
    const kept = path.join(imports, "1700000000001-kept.tar.gz");
    await writeFile(kept, "x");
    const outside = await outsideArchive();

    for (const name of ["imports/1700000000001-kept.tar.gz", ...outside.names, "imports", "imports/.."]) {
      await expect(host.backups.removeStaged(name)).rejects.toBeTruthy();
    }
    expect(await exists(kept)).toBe(true);
    expect(await exists(outside.file)).toBe(true);
    await rm(kept);
  });

  it("is taken into the import folder as a backup, a .zip as a .tar.gz", async () => {
    const staged = `imports/upload-${OWNER}-${UPLOAD}.tmp`;
    await writeTarGz(path.join(backupDir, staged), { "world/level.dat": "level" });

    const imported = await host.backups.importArchive(staged, "../My World.tar.gz");

    expect(imported.storedFilename).toBe("My World.tar.gz");
    expect(imported.location).toMatch(/^imports\/\d+-My World\.tar\.gz$/);
    expect(imported.components).toEqual(["world"]);
    expect(imported.size).toBe((await stat(path.join(backupDir, imported.location))).size);
    expect(await exists(path.join(backupDir, staged))).toBe(false);
  });

  it("is refused with a plain message when it is no archive, and nothing of it is left", async () => {
    const staged = "imports/upload-aaaaaaaa-0000-0000-0000-000000000001.tmp";
    await mkdir(path.join(backupDir, "imports"), { recursive: true });
    const before = await readdir(path.join(backupDir, "imports"));
    await writeFile(path.join(backupDir, staged), "this is not an archive");

    await expect(host.backups.importArchive(staged, "x.tar.gz")).rejects.toThrow(
      /^The uploaded file is not a backup archive that can be read/,
    );

    expect(await readdir(path.join(backupDir, "imports"))).toEqual(before);
  });

  it("is refused when an entry of a .zip cannot be read, and nothing of it is left", async () => {
    const staged = "imports/upload-aaaaaaaa-0000-0000-0000-000000000002.tmp";
    await mkdir(path.join(backupDir, "imports"), { recursive: true });
    const before = await readdir(path.join(backupDir, "imports"));
    await writeBrokenZip(path.join(backupDir, staged));

    await expect(host.backups.importArchive(staged, "x.zip")).rejects.toThrow(
      /^The uploaded file is not a backup archive that can be read/,
    );

    expect(await readdir(path.join(backupDir, "imports"))).toEqual(before);
  });

  it("from a download stops at the size an upload may have, and leaves nothing", async () => {
    const imports = path.join(backupDir, "imports");
    await mkdir(imports, { recursive: true });
    const before = await readdir(imports);
    const was = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = "10";
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
        controller.enqueue(new Uint8Array(8));
        controller.close();
      },
    });

    try {
      expect(await codeOf(host.backups.stageStream(stream, { owner: OWNER, id: randomUUID(), size: 0 }))).toBe(
        "TOO_LARGE",
      );
    } finally {
      if (was === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = was;
    }
    expect(await readdir(imports)).toEqual(before);
  });

  it("is removed when it has waited more than a day; newer ones and kept archives stay", async () => {
    const imports = path.join(backupDir, "imports");
    await mkdir(imports, { recursive: true });
    const old = path.join(imports, "upload-aaaaaaaa-0000-0000-0000-000000000005.tmp");
    const oldDownload = path.join(imports, "download-1-abc");
    const oldUsersDownload = path.join(imports, `download-${OWNER}-0f8fad5b-d9cb-469f-a165-70867728950e`);
    const fresh = path.join(imports, "upload-aaaaaaaa-0000-0000-0000-000000000006.tmp");
    const kept = path.join(imports, "1700000000000-kept.tar.gz");
    for (const file of [old, oldDownload, oldUsersDownload, fresh, kept]) await writeFile(file, "x");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const file of [old, oldDownload, oldUsersDownload, kept]) await utimes(file, twoDaysAgo, twoDaysAgo);

    expect(await host.backups.sweepStaged(24 * 60 * 60 * 1000)).toBe(3);

    expect(await exists(old)).toBe(false);
    expect(await exists(oldDownload)).toBe(false);
    expect(await exists(oldUsersDownload)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(kept)).toBe(true);
  });

  it("is only taken from the import folder", async () => {
    const outside = await outsideArchive();
    const other = "65f000000000000000000001/other.tar.gz";
    await writeTarGz(path.join(backupDir, other), { "world/level.dat": "x" });

    for (const name of [...outside.names, other, "imports", "imports/.."]) {
      await expect(host.backups.importArchive(name, "x.tar.gz")).rejects.toThrow(
        /outside the import directory/,
      );
    }
    expect(await exists(outside.file)).toBe(true);
    expect(await exists(path.join(backupDir, other))).toBe(true);
  });
});

describe("a backup job in a process of its own", () => {
  it("creates a backup, says how far it is, and hands back where the archive is", async () => {
    const s = await seedServer({ "world/level.dat": "level", "server.properties": "motd=Hi" });
    const progress: BackupProgress[] = [];

    const result = await host.backups.runJob(
      {
        type: "backup:create",
        server: s.server,
        filename: "job.tar.gz",
        components: ["world", "config"],
      },
      { onProgress: (p) => progress.push(p) },
    );

    const file = path.join(backupDir, s.server.id, "job.tar.gz");
    expect(result).toEqual({
      type: "backup:create",
      location: `${s.server.id}/job.tar.gz`,
      size: (await stat(file)).size,
      sha256: createHash("sha256").update(await readFile(file)).digest("hex"),
    });
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[0]).toEqual({ percent: 5, message: "Building archive…" });
    expect(await readTarGz(file)).toEqual({
      "world/level.dat": "level",
      "server.properties": "motd=Hi",
    });
  });

  it("restores and imports", async () => {
    const s = await seedServer({});
    const staged = "imports/upload-job.tmp";
    await writeTarGz(path.join(backupDir, staged), { "world/level.dat": "imported" });

    const imported = await host.backups.runJob({
      type: "backup:import",
      staged,
      filename: "job-import.tar.gz",
    });
    if (imported.type !== "backup:import") throw new Error("wrong kind of result");
    expect(imported.storedFilename).toBe("job-import.tar.gz");
    expect(imported.components).toEqual(["world"]);

    const restored = await host.backups.runJob({
      type: "backup:restore",
      server: s.server,
      location: imported.location,
      components: ["world"],
    });
    expect(restored).toEqual({ type: "backup:restore" });
    expect(await s.content("world/level.dat")).toBe("imported");
  });

  it.each([
    [true, "old"],
    [false, undefined],
  ])("packs a folder of the older naming when the server may use it (%s)", async (mayUse, expected) => {
    const n = ++counter;
    const server: ServerRef = {
      id: `65f0000000000000000002${String(n).padStart(2, "0")}`,
      projectKey: "proj",
      identifier: `older-${n}`,
    };
    await mkdir(path.join(dataDir, server.identifier, "world"), { recursive: true });
    await writeFile(path.join(dataDir, server.identifier, "world", "level.dat"), "old");
    const asked: ServerRef[] = [];
    const storage = await import("@/host/local/storage");
    const before = process.env.AETHERA_DATA_DIR;
    process.env.AETHERA_DATA_DIR = dataDir;
    const withOlder = createLocalHost({
      docker: {} as never,
      storage: { ...storage, getBackupDir: () => backupDir },
      olderFolder: async (ref) => {
        asked.push(ref);
        return mayUse;
      },
    });

    try {
      const result = await withOlder.backups.runJob({
        type: "backup:create",
        server,
        filename: "older.tar.gz",
        components: ["world"],
      });
      if (result.type !== "backup:create") throw new Error("wrong kind of result");
      expect((await readTarGz(path.join(backupDir, result.location)))["world/level.dat"]).toBe(expected);
      expect(asked).toEqual([server]);
    } finally {
      if (before === undefined) delete process.env.AETHERA_DATA_DIR;
      else process.env.AETHERA_DATA_DIR = before;
    }
  });

  it("converts a world zip uploaded in pieces, with no server's folder to name", async () => {
    const archiver = (await import("archiver")).default;
    const uploads = path.join(dataDir, ".uploads-in-pieces");
    const staged = `upload-${OWNER}-${randomUUID()}.tmp`;
    await mkdir(uploads, { recursive: true });
    const archive = archiver("zip");
    const done = pipeline(archive, createWriteStream(path.join(uploads, staged)));
    archive.append("level", { name: "world/level.dat" });
    archive.append("plugin", { name: "plugins/x.jar" });
    await archive.finalize();
    await done;
    const into = `restores/${randomUUID()}.tar.gz`;
    const progress: BackupProgress[] = [];

    const result = await host.backups.runJob(
      { type: "world:convert", staged, into },
      { onProgress: (p) => progress.push(p) },
    );

    const file = path.join(backupDir, into);
    expect(result).toEqual({ type: "world:convert", location: into, size: (await stat(file)).size, unpacked: 5 });
    expect(await readTarGz(file)).toEqual({ "world/level.dat": "level" });
    expect(progress.length).toBeGreaterThan(0);
  });

  it("says a world zip that is at fault as the job's input (JobInputError), and anything else as it is", async () => {
    const { JobInputError } = await import("@/host/errors");
    const uploads = path.join(dataDir, ".uploads-in-pieces");
    await mkdir(uploads, { recursive: true });
    const noZip = `upload-${OWNER}-${randomUUID()}.tmp`;
    await writeFile(path.join(uploads, noZip), "not a zip at all");

    const unreadable = await host.backups
      .runJob({ type: "world:convert", staged: noZip, into: `restores/${randomUUID()}.tar.gz` })
      .catch((err: Error) => err);
    expect(unreadable).toBeInstanceOf(JobInputError);
    expect((unreadable as Error).message).toMatch(/^The zip could not be read as a world \(/);

    // A refusal the worker names keeps its name.
    const archiver = (await import("archiver")).default;
    const worldless = `upload-${OWNER}-${randomUUID()}.tmp`;
    const archive = archiver("zip");
    const done = pipeline(archive, createWriteStream(path.join(uploads, worldless)));
    archive.append("region", { name: "region/r.0.0.mca" });
    await archive.finalize();
    await done;
    const noWorld = await host.backups
      .runJob({ type: "world:convert", staged: worldless, into: `restores/${randomUUID()}.tar.gz` })
      .catch((err: Error) => err);
    expect(noWorld).toBeInstanceOf(JobInputError);
    expect(noWorld).toMatchObject({ message: "The zip holds no Minecraft world (no level.dat)", code: "NO_WORLD" });

    // An upload that is not there is no fault of a zip.
    const gone = await host.backups
      .runJob({ type: "world:convert", staged: `upload-${OWNER}-${randomUUID()}.tmp`, into: `restores/${randomUUID()}.tar.gz` })
      .catch((err: Error) => err);
    expect(gone).toBeInstanceOf(Error);
    expect(gone).not.toBeInstanceOf(JobInputError);
    expect((gone as Error).message).toBe("Not an upload to convert");
  });

  it("passes on the code and the limit the worker names, and a refusal another run may mend as the host's", async () => {
    const { HostError, JobInputError } = await import("@/host/errors");
    const archiver = (await import("archiver")).default;
    const uploads = path.join(dataDir, ".uploads-in-pieces");
    await mkdir(uploads, { recursive: true });
    const stage = async (): Promise<string> => {
      const staged = `upload-${OWNER}-${randomUUID()}.tmp`;
      const archive = archiver("zip");
      const done = pipeline(archive, createWriteStream(path.join(uploads, staged)));
      archive.append("level", { name: "world/level.dat" });
      archive.append(Buffer.alloc(3 * 1024 * 1024), { name: "world/region/r.0.0.mca" });
      await archive.finalize();
      await done;
      return staged;
    };
    const convert = async (staged: string) =>
      host.backups.runJob({ type: "world:convert", staged, into: `restores/${randomUUID()}.tar.gz` }).catch((err: Error) => err);

    const limitBefore = process.env.AETHERA_MAX_UPLOAD_BYTES;
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(2 * 1024 * 1024);
    let tooLarge: unknown;
    try {
      tooLarge = await convert(await stage());
    } finally {
      if (limitBefore === undefined) delete process.env.AETHERA_MAX_UPLOAD_BYTES;
      else process.env.AETHERA_MAX_UPLOAD_BYTES = limitBefore;
    }
    expect(tooLarge).toBeInstanceOf(JobInputError);
    expect(tooLarge).toMatchObject({ message: "The zip unpacks to more than 2 MiB", code: "ZIP_TOO_LARGE", limit: 2 * 1024 * 1024 });

    // The worker sees a backup disk with no room for the converted world.
    const optionsBefore = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require ${JSON.stringify(path.resolve(__dirname, "fixtures/no-room.cjs"))}`;
    const logged: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...said: unknown[]) => void logged.push(said.join(" ")));
    let noRoom: unknown;
    try {
      noRoom = await convert(await stage());
    } finally {
      if (optionsBefore === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = optionsBefore;
      warn.mockRestore();
    }
    expect(noRoom).toBeInstanceOf(HostError);
    expect(noRoom).not.toBeInstanceOf(JobInputError);
    expect(noRoom).toMatchObject({ code: "REFUSED", reason: "NO_DISK_ROOM" });
    expect((noRoom as Error).message).toBe("Not enough free space in the backup folder for the converted world");
    // What the worker said besides, the numbers of the disk among it, goes to the panel's log.
    expect(logged.join("\n")).toMatch(/\d+ MiB needed \(with room to spare\), \d+ MiB free/);
  });

  it("fails with what the worker says went wrong", async () => {
    const s = await seedServer({});

    await expect(
      host.backups.runJob({
        type: "backup:restore",
        server: s.server,
        location: "../outside.tar.gz",
        components: ["world"],
      }),
    ).rejects.toThrow("Backup is outside the backup directory");
  });

  it("fails with a message that names no path of the host", async () => {
    const before = process.env.AETHERA_WORKER_SCRIPT;
    process.env.AETHERA_WORKER_SCRIPT = path.join(root, "no-such-worker.js");
    try {
      const failed = await host.backups
        .runJob({ type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" })
        .catch((err: Error) => err);
      expect((failed as Error).message).toBe("The backup worker could not be run");
    } finally {
      process.env.AETHERA_WORKER_SCRIPT = before;
    }

    const missing = await host.backups
      .runJob({ type: "backup:import", staged: "imports/upload-eeeeeeee-0000-0000-0000-000000000001.tmp", filename: "x.tar.gz" })
      .catch((err: Error) => err);
    expect((missing as Error).message).not.toContain(root);
    expect((missing as Error).message).toContain("ENOENT");
  });

  it("fails when the worker script is not where the host was told", async () => {
    const before = process.env.AETHERA_WORKER_SCRIPT;
    process.env.AETHERA_WORKER_SCRIPT = path.join(root, "no-such-worker.js");
    try {
      await expect(
        host.backups.runJob({ type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" }),
      ).rejects.toThrow();
    } finally {
      process.env.AETHERA_WORKER_SCRIPT = before;
    }
  });

  it("fails when the host was not told where the worker script is", async () => {
    const before = process.env.AETHERA_WORKER_SCRIPT;
    delete process.env.AETHERA_WORKER_SCRIPT;
    try {
      await expect(
        host.backups.runJob({ type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" }),
      ).rejects.toThrow(/AETHERA_WORKER_SCRIPT/);
    } finally {
      process.env.AETHERA_WORKER_SCRIPT = before;
    }
  });

  it.each([
    '/app/x"; touch /tmp/pwned; ".js',
    "/app/$(touch pwned).js",
    "/app/`touch pwned`.js",
    "/app/a\nb.js",
  ])(
    "does not start a worker script named %j",
    async (script) => {
      const before = process.env.AETHERA_WORKER_SCRIPT;
      process.env.AETHERA_WORKER_SCRIPT = script;
      try {
        await expect(
          host.backups.runJob({ type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" }),
        ).rejects.toThrow(/must be a plain path/);
      } finally {
        process.env.AETHERA_WORKER_SCRIPT = before;
      }
    },
  );

  it("leaves nothing behind in the import folder but what was asked for", async () => {
    const names = await readdir(path.join(backupDir, "imports"));
    expect(names.some((name) => name.includes(".."))).toBe(false);
  });
});

describe("where a server's folder is", () => {
  it("is told with its name inside the data directory and whether it is there", async () => {
    const s = await seedServer({ "world/level.dat": "x" });

    expect(await host.serverDir.locate(s.server)).toEqual({
      path: s.dir,
      folder: `proj-${s.server.identifier}`,
      exists: true,
    });
    expect(
      await host.serverDir.locate({ ...s.server, identifier: "never-started" }),
    ).toMatchObject({ folder: "proj-never-started", exists: false });
    expect(await codeOf(host.serverDir.locate({ ...s.server, identifier: ".." }))).toBe(
      "INVALID_SERVER_REF",
    );
  });
});

// What is in a server's folder is written by the game, its mods and plugins.
// Any name in there may be a link to somewhere else on the host.
describe("a link in a server's folder", () => {
  /** A folder that is none of the host's business, with files nobody may get at. */
  async function elsewhere() {
    const dir = path.join(root, `elsewhere-${++counter}`);
    await mkdir(path.join(dir, "inner"), { recursive: true });
    await writeFile(path.join(dir, "secret.txt"), "secret");
    await writeFile(path.join(dir, "inner", "deep.txt"), "deep");
    return dir;
  }

  async function untouched(dir: string): Promise<void> {
    expect(await readdir(dir)).toEqual(["inner", "secret.txt"]);
    expect(await readdir(path.join(dir, "inner"))).toEqual(["deep.txt"]);
    expect(await readFile(path.join(dir, "secret.txt"), "utf-8")).toBe("secret");
    expect(await readFile(path.join(dir, "inner", "deep.txt"), "utf-8")).toBe("deep");
  }

  async function linkedServer() {
    const s = await seedServer({ "world/level.dat": "level", "config/a.toml": "a = 1" });
    const outside = await elsewhere();
    // In place of a single file and of a whole folder a component names,
    // and further down in folders that are real.
    await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "server.properties"), "file");
    await symlink(outside, path.join(s.dir, "mods"), "dir");
    await symlink(outside, path.join(s.dir, "world", "linked"), "dir");
    await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "config", "link.txt"), "file");
    return { s, outside };
  }

  const restoreEntries = {
    "server.properties": "motd=New",
    "mods/secret.txt": "from the archive",
    "mods/new.jar": "mod",
    "world/linked/secret.txt": "from the archive",
    "world/level.dat": "new",
    "config/link.txt": "from the archive",
  };

  async function restoredAsRealFiles(s: Awaited<ReturnType<typeof seedServer>>): Promise<void> {
    for (const [name, content] of Object.entries(restoreEntries)) {
      expect(await s.content(name)).toBe(content);
    }
    expect((await lstat(path.join(s.dir, "server.properties"))).isFile()).toBe(true);
    expect((await lstat(path.join(s.dir, "mods"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(s.dir, "world", "linked"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(s.dir, "config", "link.txt"))).isFile()).toBe(true);
  }

  it("is left out of a backup, with all that is behind it", async () => {
    const { s } = await linkedServer();

    const archive = await host.backups.create(s.server, {
      filename: "links.tar.gz",
      components: ["world", "config", "mods"],
    });

    expect(await readTarGz(path.join(backupDir, archive.location))).toEqual({
      "world/level.dat": "level",
      "config/a.toml": "a = 1",
    });
  });

  it("is left out of a backup the worker makes", async () => {
    const { s } = await linkedServer();

    await host.backups.runJob({
      type: "backup:create",
      server: s.server,
      filename: "links.tar.gz",
      components: ["world", "config", "mods"],
    });

    expect(await readTarGz(path.join(backupDir, s.server.id, "links.tar.gz"))).toEqual({
      "world/level.dat": "level",
      "config/a.toml": "a = 1",
    });
  });

  it("is never written through by a restore: it makes way for what the archive holds", async () => {
    const { s, outside } = await linkedServer();
    const location = `${s.server.id}/r.tar.gz`;
    await writeTarGz(path.join(backupDir, location), restoreEntries);

    await host.backups.restore(s.server, location);

    await untouched(outside);
    await restoredAsRealFiles(s);
  });

  it("is never written through by a restore the worker does", async () => {
    const { s, outside } = await linkedServer();
    const location = `${s.server.id}/r.tar.gz`;
    await writeTarGz(path.join(backupDir, location), restoreEntries);

    await host.backups.runJob({ type: "backup:restore", server: s.server, location, components: [
      "world",
      "config",
      "mods",
    ] });

    await untouched(outside);
    await restoredAsRealFiles(s);
  });

  it("is not made by a restore: an archive's links are left out", async () => {
    const s = await seedServer({});
    const outside = await elsewhere();
    const location = `${s.server.id}/links.tar.gz`;
    await mkdir(path.join(backupDir, s.server.id), { recursive: true });
    const pack = tar.pack();
    pack.entry({ name: "world/evil", type: "symlink", linkname: outside });
    pack.entry({ name: "world/evil/secret.txt" }, "from the archive");
    pack.entry({ name: "world/hard", type: "link", linkname: path.join(outside, "secret.txt") });
    pack.entry({ name: "world/level.dat" }, "level");
    pack.finalize();
    await pipeline(pack, createGzip(), createWriteStream(path.join(backupDir, location)));

    await host.backups.restore(s.server, location);

    await untouched(outside);
    expect((await lstat(path.join(s.dir, "world", "evil"))).isDirectory()).toBe(true);
    expect(await s.content("world/evil/secret.txt")).toBe("from the archive");
    expect(await s.content("world/level.dat")).toBe("level");
    expect(await s.exists("world/hard")).toBe(false);
  });
});
