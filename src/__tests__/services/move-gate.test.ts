import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

// While a server moves to another host (design 6.7 step 1) its start, stop,
// backup and file actions are refused, and its ports and folder name count on
// the target as well. Without a move nothing of this changes.

vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/paperview.service", () => ({
  isPaperviewReady: vi.fn().mockResolvedValue(false),
  uploadBackupToShare: vi.fn(),
}));

let servers: typeof import("@/lib/services/server.service");
let files: typeof import("@/lib/services/file.service");
let addons: typeof import("@/lib/services/addon.service");
let configFiles: typeof import("@/lib/services/config-files.service");
let properties: typeof import("@/lib/services/server-properties.service");
let backups: typeof import("@/lib/services/backup.service");
let strategy: typeof import("@/lib/services/backup-strategy.service");
let restores: typeof import("@/lib/services/server-restore");
let ports: typeof import("@/lib/services/port-check.service");
let folders: typeof import("@/lib/services/server-folders.service");
let alone: typeof import("@/lib/nodes/alone");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let HostEmptyRunModel: typeof import("@/lib/db/models/host-empty-run").HostEmptyRunModel;

let mongo: MongoMemoryServer;
let root: string;
let counter = 0;
const ACTOR = new mongoose.Types.ObjectId().toString();
const NODE = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-move-gate-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");

  servers = await import("@/lib/services/server.service");
  files = await import("@/lib/services/file.service");
  addons = await import("@/lib/services/addon.service");
  configFiles = await import("@/lib/services/config-files.service");
  properties = await import("@/lib/services/server-properties.service");
  backups = await import("@/lib/services/backup.service");
  strategy = await import("@/lib/services/backup-strategy.service");
  restores = await import("@/lib/services/server-restore");
  ports = await import("@/lib/services/port-check.service");
  folders = await import("@/lib/services/server-folders.service");
  alone = await import("@/lib/nodes/alone");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  HostEmptyRunModel = (await import("@/lib/db/models/host-empty-run")).HostEmptyRunModel;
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
  await HostEmptyRunModel.deleteMany({});
});

async function seed(options: { status?: "stopped" | "running"; moving?: boolean; to?: string } = {}) {
  const identifier = `mc-${++counter}`;
  const server = await ServerModel.create({
    name: "Server",
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 30000 + counter,
    memory: 1024,
    status: options.status ?? "stopped",
    ...(options.status === "running" ? { containerId: `container-${counter}` } : {}),
    startOnBoot: true,
    ...(options.moving
      ? { move: { id: new mongoose.Types.ObjectId(), to: options.to ?? NODE, since: new Date() } }
      : {}),
  });
  const file = path.join(root, "backup", String(server._id), "b.tar.gz");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "an archive");
  const backup = await BackupModel.create({
    serverId: server._id,
    name: "Server",
    filename: "b.tar.gz",
    path: file,
    size: 10,
    components: ["world"],
    status: "completed",
    strategy: "sync",
    createdBy: ACTOR,
  });
  return { server, serverId: String(server._id), backupId: String(backup._id) };
}

const moving = { statusCode: 409, code: "SERVER_MOVING" };

describe("a server that is being moved", () => {
  it("is not started", async () => {
    const { serverId } = await seed({ moving: true });
    await expect(servers.beginStartServer(serverId, ACTOR)).rejects.toMatchObject(moving);
    expect((await ServerModel.findById(serverId).lean())?.status).toBe("stopped");
  });

  it("is not stopped, soft-stopped or restarted by a user", async () => {
    const { serverId } = await seed({ moving: true, status: "running" });
    await expect(servers.beginStopServer(serverId, ACTOR)).rejects.toMatchObject(moving);
    await expect(servers.beginSoftStopServer(serverId, ACTOR)).rejects.toMatchObject(moving);
    await expect(servers.beginRestartServer(serverId, ACTOR)).rejects.toMatchObject(moving);
    expect((await ServerModel.findById(serverId).lean())?.status).toBe("running");
  });

  it("has no file action: tree, read, write, upload, delete, move", async () => {
    const { serverId } = await seed({ moving: true });
    await expect(files.getFileTree(serverId)).rejects.toMatchObject(moving);
    await expect(files.readFile(serverId, "server.properties")).rejects.toMatchObject(moving);
    await expect(files.writeFile(serverId, "a.txt", "x")).rejects.toMatchObject(moving);
    await expect(files.deleteFile(serverId, "a.txt")).rejects.toMatchObject(moving);
    await expect(files.moveFile(serverId, "a.txt", "b.txt")).rejects.toMatchObject(moving);
  });

  it("has no add-on, configuration file or properties change", async () => {
    const { serverId } = await seed({ moving: true });
    await expect(addons.deleteMod(serverId, "a.jar")).rejects.toMatchObject(moving);
    await expect(configFiles.writeConfigFile(serverId, "plugins/Essentials/config.yml", "x: 1")).rejects.toMatchObject(moving);
    await expect(properties.writeServerProperties(serverId, { motd: "hi" })).rejects.toMatchObject(moving);
  });

  it("has no new backup, no restore, and its backups are not deleted", async () => {
    const { serverId, backupId } = await seed({ moving: true });
    await expect(strategy.createBackupWithStrategy(serverId, ["world"], ACTOR)).rejects.toMatchObject(moving);
    await expect(restores.claimRestore(serverId)).rejects.toMatchObject(moving);
    await expect(backups.deleteBackup(backupId, ACTOR)).rejects.toMatchObject(moving);
    expect(await BackupModel.exists({ _id: backupId })).toBeTruthy();
  });

  it("keeps its settings and its record", async () => {
    const { serverId } = await seed({ moving: true });
    await expect(servers.updateServer(serverId, { name: "Other" })).rejects.toMatchObject(moving);
    await expect(servers.deleteServer(serverId, ACTOR)).rejects.toMatchObject(moving);
    expect(await ServerModel.exists({ _id: serverId })).toBeTruthy();
  });

  it("is not on the list a node starts on its own", async () => {
    await seed({ moving: true, to: new mongoose.Types.ObjectId().toString() });
    await ServerModel.updateMany({}, { $set: { host: NODE } });
    const { server } = await seed();
    await ServerModel.updateOne({ _id: server._id }, { $set: { host: NODE } });
    const list = await alone.autonomyList(NODE);
    expect(list.servers.map((s) => s.identifier)).toEqual([server.identifier]);
  });

  it("takes its ports and its folder name on the host it moves to", async () => {
    const { server } = await seed({ moving: true, to: NODE });
    await expect(
      ports.findPortUse({ ports: [server.port], host: NODE, quick: true }),
    ).resolves.toMatchObject({ port: server.port, by: "server" });
    await expect(
      folders.assertServerNamesFree({ projectKey: "proj", identifier: server.identifier, host: NODE }),
    ).rejects.toMatchObject({ code: "IDENTIFIER_TAKEN" });
  });

  it("takes the port picked for the host it moves to there, not its own", async () => {
    const { server } = await seed();
    await ServerModel.updateOne(
      { _id: server._id },
      { $set: { move: { id: new mongoose.Types.ObjectId(), to: NODE, since: new Date(), port: 40000 } } },
    );
    await expect(ports.findPortUse({ ports: [40000], host: NODE, quick: true })).resolves.toMatchObject({
      port: 40000,
      by: "server",
    });
    await expect(ports.findPortUse({ ports: [server.port], host: NODE, quick: true })).resolves.toBeNull();
  });

  it("refuses a backup of a deleted server that a run copies now", async () => {
    const { backupId } = await seed();
    await HostEmptyRunModel.create({
      from: "local",
      to: NODE,
      startedBy: ACTOR,
      state: "running",
      items: [{ kind: "backup", refId: backupId, name: "b.tar.gz", state: "moving" }],
    });
    await expect(backups.deleteBackup(backupId, ACTOR)).rejects.toMatchObject(moving);
  });
});

describe("a server that is not moved", () => {
  it("does not count on another host", async () => {
    const { server } = await seed();
    await expect(ports.findPortUse({ ports: [server.port], host: NODE, quick: true })).resolves.toBeNull();
    await expect(
      folders.assertServerNamesFree({ projectKey: "proj", identifier: server.identifier, host: NODE }),
    ).resolves.toBeUndefined();
  });

  it("is still deleted, changed and restored as before", async () => {
    const { serverId } = await seed();
    await expect(servers.updateServer(serverId, { name: "Other" })).resolves.toMatchObject({ name: "Other" });
    const claimed = await restores.claimRestore(serverId);
    expect(claimed.restoringSince).toBeTruthy();
    await restores.releaseRestore(serverId);
  });
});

describe("moving a server's names to a host", () => {
  it("is refused where another server has a folder of its name", async () => {
    // "proj-x" + "y" and "proj" + "x-y" are both the folder "proj-x-y".
    const dashed = await ServerModel.create({
      name: "Dashed", projectKey: "proj-x", identifier: "y", runtime: "minecraft",
      image: "itzg/minecraft-server", tag: "stable", port: 31999, memory: 1024, host: NODE,
    });
    const mover = await ServerModel.create({
      name: "Mover", projectKey: "proj", identifier: "x-y", runtime: "minecraft",
      image: "itzg/minecraft-server", tag: "stable", port: 31998, memory: 1024,
    });
    await expect(folders.assertMoveNamesFree(mover, NODE)).rejects.toMatchObject({ code: "IDENTIFIER_TAKEN" });
    await ServerModel.deleteOne({ _id: dashed._id });
    await expect(folders.assertMoveNamesFree(mover, NODE)).resolves.toBeUndefined();
  });

  it("onto the panel's machine is refused next to an older server with the same identifier", async () => {
    const older = new Date("2026-01-01T00:00:00Z");
    await ServerModel.collection.insertOne({
      name: "Old", projectKey: "a", identifier: "smp", runtime: "minecraft", image: "itzg/minecraft-server",
      tag: "stable", port: 32001, memory: 1024, status: "stopped", createdAt: older, updatedAt: older,
    });
    const id = new mongoose.Types.ObjectId();
    await ServerModel.collection.insertOne({
      _id: id, name: "Moving", projectKey: "b", identifier: "smp", runtime: "minecraft", image: "itzg/minecraft-server",
      tag: "stable", port: 32002, memory: 1024, status: "stopped", host: NODE, createdAt: older, updatedAt: older,
    });
    const mover = (await ServerModel.findById(id).lean())!;
    await expect(folders.assertMoveNamesFree(mover, "local")).rejects.toMatchObject({ code: "IDENTIFIER_TAKEN" });
    // A server made after the change has no folder of the older naming to share.
    await ServerModel.collection.updateOne({ _id: id }, { $set: { createdAt: new Date() } });
    const younger = (await ServerModel.findById(id).lean())!;
    await expect(folders.assertMoveNamesFree(younger, "local")).resolves.toBeUndefined();
  });
});
