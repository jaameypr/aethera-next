import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, readdir } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import archiver from "archiver";

// Backups made by the panel itself (no worker, no module), on throwaway data
// and backup directories: what ends up in the archive, on disk and in the
// database.

vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));

let svc: typeof import("@/lib/services/backup.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;

let mongo: MongoMemoryServer;
let root: string;
let dataDir: string;
let backupDir: string;
let counter = 0;

const PROJECT_KEY = "proj";
const ACTOR = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-backups-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  await mkdir(dataDir, { recursive: true });
  process.env.AETHERA_DATA_DIR = dataDir;
  process.env.AETHERA_BACKUP_DIR = backupDir;

  svc = await import("@/lib/services/backup.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await BackupModel.deleteMany({});
});

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function seedServer(
  files: Record<string, string>,
  overrides: Record<string, unknown> = {},
) {
  const identifier = `mc-${++counter}`;
  const server = await ServerModel.create({
    name: "My Server!",
    projectKey: PROJECT_KEY,
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status: "stopped",
    ...overrides,
  });

  const dir = path.join(dataDir, `${PROJECT_KEY}-${identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }

  return {
    id: String(server._id),
    dir,
    content: (file: string) => readFile(path.join(dir, file), "utf-8"),
    exists: (file: string) => exists(path.join(dir, file)),
    wipe: async () => {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
    },
  };
}

/** Writes a .tar.gz with the given entries (names as they are, forward slashes). */
async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function writeZip(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const archive = archiver("zip");
  const done = pipeline(archive, createWriteStream(file));
  for (const [name, content] of Object.entries(entries)) archive.append(content, { name });
  await archive.finalize();
  await done;
}

/** A backup record whose archive holds `entries`. */
async function seedBackup(serverId: string, entries: Record<string, string>) {
  const file = path.join(backupDir, serverId, `seed-${++counter}.tar.gz`);
  await writeTarGz(file, entries);
  const backup = await BackupModel.create({
    serverId,
    name: "seed",
    filename: path.basename(file),
    path: file,
    size: (await stat(file)).size,
    components: ["world"],
    status: "completed",
    strategy: "sync",
    createdBy: ACTOR,
  });
  return { id: String(backup._id), file };
}

describe("creating a backup", () => {
  it("writes an archive into the server's backup folder and records it", async () => {
    const server = await seedServer({ "world/level.dat": "level", "server.properties": "motd=Hi" });

    const backup = await svc.createBackup(server.id, ["world", "config"], ACTOR);

    expect(backup.filename).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-My_Server_\.tar\.gz$/);
    expect(backup.path).toBe(path.join(backupDir, server.id, backup.filename));
    expect(backup).toMatchObject({
      name: "My Server!",
      components: ["world", "config"],
      status: "completed",
      strategy: "sync",
    });
    expect(String(backup.serverId)).toBe(server.id);
    expect(String(backup.createdBy)).toBe(ACTOR);
    expect(backup.size).toBe((await stat(backup.path)).size);
    expect(backup.size).toBeGreaterThan(0);
  });

  it("holds what the chosen components cover, and nothing else", async () => {
    const server = await seedServer({
      "world/level.dat": "level",
      "world_nether/DIM-1/r.mca": "nether",
      "config/paper.yml": "x: 1",
      "mods/a.jar": "mod",
      "logs/latest.log": "log",
    });

    const backup = await svc.createBackup(server.id, ["world", "config"], ACTOR);
    await server.wipe();
    await svc.restoreBackup(String(backup._id), server.id);

    expect(await server.content("world/level.dat")).toBe("level");
    expect(await server.content("world_nether/DIM-1/r.mca")).toBe("nether");
    expect(await server.content("config/paper.yml")).toBe("x: 1");
    expect(await server.exists("mods/a.jar")).toBe(false);
    expect(await server.exists("logs/latest.log")).toBe(false);
  });

  it("packs a world that is larger than what is held in memory at once", async () => {
    const region = "r".repeat(3 * 1024 * 1024);
    const server = await seedServer({ "world/region/r.0.0.mca": region, "world/level.dat": "level" });

    const backup = await svc.createBackup(server.id, ["world"], ACTOR);
    await server.wipe();
    await svc.restoreBackup(String(backup._id), server.id);

    expect((await server.content("world/region/r.0.0.mca")).length).toBe(region.length);
    expect(await server.content("world/level.dat")).toBe("level");
  }, 20_000);

  it("holds the single files of a component, not only its folders", async () => {
    const server = await seedServer({
      "server.properties": "motd=Hi",
      "bukkit.yml": "a: 1",
      "spigot.yml": "b: 2",
      "paper.yml": "c: 3",
      "config/mod.toml": "d = 4",
      "eula.txt": "eula=true",
    });

    const backup = await svc.createBackup(server.id, ["config"], ACTOR);
    const described = await svc.describeBackupComponents(String(backup._id));
    await server.wipe();
    await svc.restoreBackup(String(backup._id), server.id);

    expect([...described.components.config].sort()).toEqual([
      "bukkit.yml",
      "config/mod.toml",
      "paper.yml",
      "server.properties",
      "spigot.yml",
    ]);
    expect(await server.content("server.properties")).toBe("motd=Hi");
    expect(await server.content("bukkit.yml")).toBe("a: 1");
    expect(await server.content("spigot.yml")).toBe("b: 2");
    expect(await server.content("paper.yml")).toBe("c: 3");
    expect(await server.content("config/mod.toml")).toBe("d = 4");
    expect(await server.exists("eula.txt")).toBe(false);
  });

  it("is refused while the server is not stopped", async () => {
    const server = await seedServer({ "world/level.dat": "x" }, { status: "running", containerId: "c-1" });

    await expect(svc.createBackup(server.id, ["world"], ACTOR)).rejects.toThrow(
      "Server must be stopped to create a backup",
    );
    expect(await BackupModel.countDocuments()).toBe(0);
  });

  it("is refused when the server's folder would not fit into what is left of its quota", async () => {
    const server = await seedServer({ "world/level.dat": "x".repeat(2048) }, { maxBackupStorageGb: 1 });
    await BackupModel.create({
      serverId: server.id,
      name: "earlier",
      filename: "earlier.tar.gz",
      path: path.join(backupDir, server.id, "earlier.tar.gz"),
      size: 1024 ** 3 - 1024,
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: ACTOR,
    });

    await expect(svc.createBackup(server.id, ["world"], ACTOR)).rejects.toThrow(
      "Backup quota exceeded: 1.00 GB used of 1 GB allowed.",
    );
    expect(await BackupModel.countDocuments()).toBe(1);
    expect(await exists(path.join(backupDir, server.id))).toBe(false);
  });

  it("is refused when the server's folder cannot be measured: unknown is not small", async () => {
    const server = await seedServer({ "world/level.dat": "x" }, { maxBackupStorageGb: 1 });
    const { getLocalHost } = await import("@/lib/hosts");
    const size = vi
      .spyOn(getLocalHost().serverDir, "size")
      .mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(svc.createBackup(server.id, ["world"], ACTOR)).rejects.toThrow(
        "The server's folder could not be measured",
      );
      expect(await BackupModel.countDocuments()).toBe(0);
    } finally {
      size.mockRestore();
      warn.mockRestore();
    }
  });

  it("fits when the folder is smaller than what is left of the quota", async () => {
    const server = await seedServer({ "world/level.dat": "x".repeat(512) }, { maxBackupStorageGb: 1 });

    await expect(svc.createBackup(server.id, ["world"], ACTOR)).resolves.toMatchObject({
      status: "completed",
    });
  });

  it("is refused for a server that does not exist", async () => {
    await expect(
      svc.createBackup(new mongoose.Types.ObjectId().toString(), ["world"], ACTOR),
    ).rejects.toThrow("Server not found");
  });
});

describe("listing and deleting backups", () => {
  it("lists a server's backups, newest first", async () => {
    const server = await seedServer({ "world/level.dat": "x" });
    const first = await svc.createBackup(server.id, ["world"], ACTOR);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await svc.createBackup(server.id, ["world"], ACTOR);

    const listed = await svc.listBackups(server.id);

    expect(listed.map((b) => String(b._id))).toEqual([String(second._id), String(first._id)]);
  });

  it("deletes the archive and the record", async () => {
    const server = await seedServer({ "world/level.dat": "x" });
    const backup = await svc.createBackup(server.id, ["world"], ACTOR);

    await svc.deleteBackup(String(backup._id), ACTOR);

    expect(await exists(backup.path)).toBe(false);
    expect(await BackupModel.countDocuments()).toBe(0);
  });

  it("deletes the record when the archive is already gone", async () => {
    const server = await seedServer({ "world/level.dat": "x" });
    const backup = await svc.createBackup(server.id, ["world"], ACTOR);
    await rm(backup.path);

    await svc.deleteBackup(String(backup._id), ACTOR);

    expect(await BackupModel.countDocuments()).toBe(0);
  });

  it("deletes a backup whose server was deleted, its archive included", async () => {
    const server = await seedServer({ "world/level.dat": "x" });
    const backup = await svc.createBackup(server.id, ["world"], ACTOR);
    await ServerModel.deleteOne({ _id: server.id });

    expect(await svc.deleteBackup(String(backup._id), ACTOR)).toEqual({ fileLeftInPlace: false });

    expect(await exists(backup.path)).toBe(false);
    expect(await BackupModel.countDocuments()).toBe(0);
  });

  it("logs who deleted it, not who made it", async () => {
    const { logAction } = await import("@/lib/services/project.service");
    const server = await seedServer({ "world/level.dat": "x" });
    const backup = await svc.createBackup(server.id, ["world"], ACTOR);
    const other = new mongoose.Types.ObjectId().toString();

    await svc.deleteBackup(String(backup._id), other);

    expect(logAction).toHaveBeenLastCalledWith(
      PROJECT_KEY,
      "BACKUP_DELETED",
      other,
      expect.objectContaining({ backupId: String(backup._id) }),
    );
  });

  it("refuses a backup that does not exist", async () => {
    await expect(svc.deleteBackup(new mongoose.Types.ObjectId().toString(), ACTOR)).rejects.toThrow(
      "Backup not found",
    );
  });
});

describe("restoring a backup", () => {
  it("puts every file of the archive into the server's folder, over what is there", async () => {
    const server = await seedServer({ "world/level.dat": "current", "keep.txt": "keep" });
    const backup = await seedBackup(server.id, {
      "world/level.dat": "from backup",
      "plugins/Essentials/config.yml": "x: 1",
    });

    await svc.restoreBackup(backup.id, server.id);

    expect(await server.content("world/level.dat")).toBe("from backup");
    expect(await server.content("plugins/Essentials/config.yml")).toBe("x: 1");
    expect(await server.content("keep.txt")).toBe("keep");
  });

  it("removes the world's session lock, which would keep the server from starting", async () => {
    const server = await seedServer({ "world/session.lock": "lock" });
    const backup = await seedBackup(server.id, { "world/level.dat": "x" });

    await svc.restoreBackup(backup.id, server.id);

    expect(await server.exists("world/session.lock")).toBe(false);
  });

  it("leaves out an entry that would land outside the server's folder", async () => {
    const server = await seedServer({});
    const backup = await seedBackup(server.id, {
      "../escaped.txt": "out",
      "world/level.dat": "in",
    });

    await svc.restoreBackup(backup.id, server.id);

    expect(await exists(path.join(dataDir, "escaped.txt"))).toBe(false);
    expect(await server.content("world/level.dat")).toBe("in");
  });

  it("is refused while the server is not stopped", async () => {
    const server = await seedServer({}, { status: "running", containerId: "c-1" });
    const backup = await seedBackup(server.id, { "world/level.dat": "x" });

    await expect(svc.restoreBackup(backup.id, server.id)).rejects.toThrow(
      "Server must be stopped to restore a backup",
    );
    expect(await server.exists("world/level.dat")).toBe(false);
  });

  it("restores only the chosen components when asked to", async () => {
    const server = await seedServer({});
    const backup = await seedBackup(server.id, {
      "world/level.dat": "level",
      "world/datapacks/pack.zip": "pack",
      "server.properties": "motd=Hi",
      "config/paper.yml": "x: 1",
      "mods/a.jar": "mod",
      "plugins/b.jar": "plugin",
    });

    await svc.restoreBackupSelective(backup.id, server.id, ["config", "mods"]);

    expect(await server.content("server.properties")).toBe("motd=Hi");
    expect(await server.content("config/paper.yml")).toBe("x: 1");
    expect(await server.content("mods/a.jar")).toBe("mod");
    expect(await server.exists("world/level.dat")).toBe(false);
    expect(await server.exists("plugins/b.jar")).toBe(false);
  });
});

describe("looking into a backup", () => {
  it("sorts its files by component and counts them", async () => {
    const server = await seedServer({});
    const backup = await seedBackup(server.id, {
      "world/level.dat": "12345",
      "world/datapacks/pack.zip": "123",
      "server.properties": "12",
      "mods/a.jar": "1",
      "plugins/b.jar": "1",
      "logs/latest.log": "1234567",
    });

    const described = await svc.describeBackupComponents(backup.id);

    expect(described).toEqual({
      components: {
        // "world" is asked first, so a datapack inside the world counts as world.
        world: ["world/level.dat", "world/datapacks/pack.zip"],
        config: ["server.properties"],
        mods: ["mods/a.jar"],
        plugins: ["plugins/b.jar"],
        datapacks: [],
      },
      truncated: false,
      totalFiles: 6,
      totalSize: 19,
    });
  });
});

describe("importing a backup", () => {
  // An upload waits in the import folder of the backup directory, and is named
  // by where it is in that directory.
  const stagedAt = (name: string) => path.join(backupDir, "imports", name);

  it("moves a .tar.gz into the import folder and records what it holds", async () => {
    const temp = stagedAt("upload-1.tmp");
    await writeTarGz(temp, { "world/level.dat": "level", "mods/a.jar": "mod" });

    const backup = await svc.importBackup("imports/upload-1.tmp", "My World.tar.gz", ACTOR);

    expect(await exists(temp)).toBe(false);
    expect(path.dirname(backup.path)).toBe(path.join(backupDir, "imports"));
    expect(path.basename(backup.path)).toMatch(/^\d+-My World\.tar\.gz$/);
    expect(backup).toMatchObject({
      name: "My World",
      filename: "My World.tar.gz",
      components: ["world", "mods"],
      status: "completed",
      strategy: "import",
    });
    expect(String(backup.serverId)).toBe("000000000000000000000000");
    expect(backup.size).toBe((await stat(backup.path)).size);
  });

  it("turns a .zip into a .tar.gz that can be restored", async () => {
    const temp = stagedAt("upload-2.tmp");
    await writeZip(temp, { "world/level.dat": "level", "plugins/b.jar": "plugin" });

    const backup = await svc.importBackup("imports/upload-2.tmp", "pack.zip", ACTOR);

    expect(await exists(temp)).toBe(false);
    expect(backup).toMatchObject({
      name: "pack",
      filename: "pack.tar.gz",
      components: ["world", "plugins"],
      strategy: "import",
    });

    const server = await seedServer({});
    await svc.restoreBackup(String(backup._id), server.id);
    expect(await server.content("world/level.dat")).toBe("level");
    expect(await server.content("plugins/b.jar")).toBe("plugin");
  });

  it("stores the archive under the name's last part only", async () => {
    const temp = stagedAt("upload-3.tmp");
    await writeTarGz(temp, { "world/level.dat": "x" });

    const backup = await svc.importBackup("imports/upload-3.tmp", "../../etc/evil.tar.gz", ACTOR);

    expect(path.dirname(backup.path)).toBe(path.join(backupDir, "imports"));
    expect((await readdir(path.join(backupDir, "imports"))).every((f) => !f.includes(".."))).toBe(true);
  });

  it("takes nothing from outside the import folder", async () => {
    const outside = path.join(root, "incoming", "upload-4.tmp");
    await writeTarGz(outside, { "world/level.dat": "x" });

    await expect(svc.importBackup(outside, "x.tar.gz", ACTOR)).rejects.toThrow(
      "Import source is outside the import directory",
    );
    await expect(svc.importBackup("../incoming/upload-4.tmp", "x.tar.gz", ACTOR)).rejects.toThrow(
      "Import source is outside the import directory",
    );

    expect(await exists(outside)).toBe(true);
    expect(await BackupModel.countDocuments()).toBe(0);
  });
});
