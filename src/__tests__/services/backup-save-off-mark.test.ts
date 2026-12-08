import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm } from "node:fs/promises";

// A backup of a running server turns its auto-save off first. When the
// backup cannot be set up after that (or has ended), save-on is sent; the
// mark on the record that saves are off goes only once save-on got through.
// While it did not, the mark stays, and the panel's start (or, for a node,
// the node's next connect) sends save-on again.

const saves = vi.hoisted(() => ({
  issueMinecraftSaveOff: vi.fn().mockResolvedValue(undefined),
  issueMinecraftSaveOn: vi.fn().mockResolvedValue(true),
}));
const log = vi.hoisted(() => ({ logAction: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/services/project.service", () => log);
vi.mock("@/lib/services/paperview.service", () => ({
  isPaperviewReady: vi.fn().mockResolvedValue(false),
  uploadBackupToShare: vi.fn(),
}));
vi.mock("@/lib/services/minecraft-saves", () => saves);
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));
// The job itself is not what this is about.
vi.mock("@/lib/workers/backup-runner", () => ({ dispatchBackupJob: vi.fn().mockResolvedValue(undefined) }));

let strategy: typeof import("@/lib/services/backup-strategy.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
let mongo: MongoMemoryServer;
let root: string;
let dataDir: string;
let counter = 0;
const ACTOR = new mongoose.Types.ObjectId().toString();
const fetchMock = vi.fn();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-save-off-"));
  dataDir = path.join(root, "run");
  process.env.AETHERA_DATA_DIR = dataDir;
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
  strategy = await import("@/lib/services/backup-strategy.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  InstalledModuleModel = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
  await (await import("@/lib/db/connection")).connectDB();
  await BackupModel.syncIndexes();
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
  await InstalledModuleModel.deleteMany({});
  saves.issueMinecraftSaveOff.mockClear();
  saves.issueMinecraftSaveOn.mockReset();
  saves.issueMinecraftSaveOn.mockResolvedValue(true);
  log.logAction.mockReset();
  log.logAction.mockResolvedValue(undefined);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A running server on this machine, with its folder. */
async function runningServer(): Promise<string> {
  const identifier = `mc-${++counter}`;
  await mkdir(path.join(dataDir, `proj-${identifier}`), { recursive: true });
  const server = await ServerModel.create({
    name: "Survival",
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status: "running",
    containerId: `c-${counter}`,
  });
  return String(server._id);
}

async function withModule() {
  await InstalledModuleModel.create({
    moduleId: "async-backups",
    name: "Async Backups",
    version: "1.0.0",
    type: "docker",
    exposure: "internal",
    status: "running",
    manifest: {},
    config: [],
    internalUrl: "http://aethera-mod-async-backups:8080",
    installedBy: ACTOR,
  });
}

async function onlyBackupOf(serverId: string) {
  const backups = await BackupModel.find({ serverId }).lean();
  expect(backups).toHaveLength(1);
  return backups[0];
}

describe("a backup through the worker that cannot be set up after save-off", () => {
  async function failedSetup(serverId: string) {
    // What is written after save-off fails: the job is never handed on.
    log.logAction.mockRejectedValueOnce(new Error("The log cannot be written"));
    await expect(strategy.createBackupWithStrategy(serverId, ["world"], ACTOR)).rejects.toThrow(
      "The log cannot be written",
    );
    expect(saves.issueMinecraftSaveOff).toHaveBeenCalledWith(serverId);
    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(serverId);
    return onlyBackupOf(serverId);
  }

  it("keeps the mark while save-on did not get through", async () => {
    const id = await runningServer();
    saves.issueMinecraftSaveOn.mockResolvedValue(false);

    const backup = await failedSetup(id);

    expect(backup.status).toBe("failed");
    expect(backup.saveOffIssued).toBe(true);
  });

  it("clears the mark once save-on got through", async () => {
    const id = await runningServer();

    const backup = await failedSetup(id);

    expect(backup.status).toBe("failed");
    expect(backup.saveOffIssued).toBe(false);
  });
});

describe("a backup through the async-backups module that cannot be handed to it after save-off", () => {
  async function refusedByModule(serverId: string) {
    await withModule();
    fetchMock.mockResolvedValue(new Response("busy", { status: 503 }));
    await expect(strategy.createBackupWithStrategy(serverId, ["world"], ACTOR)).rejects.toThrow(/503/);
    expect(saves.issueMinecraftSaveOff).toHaveBeenCalledWith(serverId);
    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(serverId);
    return onlyBackupOf(serverId);
  }

  it("keeps the mark while save-on did not get through", async () => {
    const id = await runningServer();
    saves.issueMinecraftSaveOn.mockResolvedValue(false);

    const backup = await refusedByModule(id);

    expect(backup.status).toBe("failed");
    expect(backup.saveOffIssued).toBe(true);
  });

  it("clears the mark once save-on got through", async () => {
    const id = await runningServer();

    const backup = await refusedByModule(id);

    expect(backup.status).toBe("failed");
    expect(backup.saveOffIssued).toBe(false);
  });
});

describe("the async-backups module's report on a backup of a running server", () => {
  async function reported(serverId: string) {
    await withModule();
    fetchMock.mockResolvedValue(Response.json({ jobId: "job-1" }));
    const started = await strategy.createBackupWithStrategy(serverId, ["world"], ACTOR);
    expect((await BackupModel.findById(started._id).lean())?.saveOffIssued).toBe(true);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const token = new URL((JSON.parse(String(init.body)) as { callbackUrl: string }).callbackUrl).searchParams.get("token");

    await strategy.completeAsyncBackup(
      { backupId: String(started._id), jobId: "job-1", status: "failed", error: "disk full" },
      token,
    );
    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(serverId);
    return onlyBackupOf(serverId);
  }

  it("keeps the mark while save-on did not get through", async () => {
    const id = await runningServer();
    saves.issueMinecraftSaveOn.mockResolvedValue(false);

    const backup = await reported(id);

    expect(backup.status).toBe("failed");
    expect(backup.saveOffIssued).toBe(true);
  });

  it("clears the mark once save-on got through", async () => {
    const id = await runningServer();

    const backup = await reported(id);

    expect(backup.status).toBe("failed");
    expect(backup.saveOffIssued).toBe(false);
  });
});
