import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

// While a backup is restored into a server, nothing starts that server: not a
// start, not a restart or rebuild, not the start after the host's boot. And a
// restore writes only into a server whose container does not run.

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

let backups: typeof import("@/lib/services/backup.service");
let strategy: typeof import("@/lib/services/backup-strategy.service");
let servers: typeof import("@/lib/services/server.service");
let runner: typeof import("@/lib/workers/backup-runner");
let host: import("@/host/types").Host;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;

let mongo: MongoMemoryServer;
let root: string;
let counter = 0;
const ACTOR = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-restore-busy-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");

  backups = await import("@/lib/services/backup.service");
  strategy = await import("@/lib/services/backup-strategy.service");
  servers = await import("@/lib/services/server.service");
  runner = await import("@/lib/workers/backup-runner");
  host = (await import("@/lib/hosts")).getLocalHost();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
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
  await AsyncJobModel.deleteMany({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A stopped server with a container that does not run, and a backup of it. */
async function seed(containerRunning = false) {
  const identifier = `mc-${++counter}`;
  const server = await ServerModel.create({
    name: "Server",
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565 + counter,
    memory: 1024,
    status: "stopped",
    containerId: `container-${counter}`,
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
  vi.spyOn(host.containers, "inspect").mockResolvedValue({
    state: {
      running: containerRunning,
      exitCode: 0,
      oomKilled: false,
      status: containerRunning ? "running" : "exited",
    },
    labels: {},
  });
  return { serverId: String(server._id), backupId: String(backup._id) };
}

/** A promise and the means to settle it from outside. */
function held<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}

/**
 * The server's restore mark as it stands each time a job is written as ended
 * (done or failed), read just before that write: whoever sees the job ended
 * may start the server at once.
 */
function restoringWhenEnded(serverId: string): (Date | null)[] {
  const marks: (Date | null)[] = [];
  const ended = (update: unknown) => {
    const status = (update as { status?: unknown } | null)?.status;
    return status === "done" || status === "error";
  };
  // findByIdAndUpdate goes through findOneAndUpdate.
  const original = AsyncJobModel.findOneAndUpdate.bind(AsyncJobModel) as (...args: unknown[]) => unknown;
  vi.spyOn(AsyncJobModel, "findOneAndUpdate").mockImplementation(((...args: unknown[]) => {
    if (!ended(args[1])) return original(...args);
    return (async () => {
      marks.push((await ServerModel.findById(serverId).lean())?.restoringSince ?? null);
      return original(...args);
    })();
  }) as never);
  return marks;
}

const RESTORING = /restored into this server/;

async function until(probe: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out");
}

describe("a restore in the worker", () => {
  it("keeps the server from being started until it has ended", async () => {
    const { serverId, backupId } = await seed();
    const job = held<import("@/host/types").BackupJobResult>();
    const runJob = vi.spyOn(host.backups, "runJob").mockReturnValue(job.promise);

    const queued = await strategy.restoreBackupViaWorker(backupId, serverId, ["world"], ACTOR);
    await until(async () => runJob.mock.calls.length === 1);

    await expect(servers.beginStartServer(serverId, ACTOR)).rejects.toThrow(RESTORING);
    await expect(servers.startServer(serverId, ACTOR)).rejects.toThrow(RESTORING);
    expect((await ServerModel.findById(serverId).lean())?.status).toBe("stopped");

    job.release({ type: "backup:restore" });
    await until(async () => (await AsyncJobModel.findById(queued._id).lean())?.status === "done");
    await until(async () => !(await ServerModel.findById(serverId).lean())?.restoringSince);
  });

  it("gives the server free before the job reads as done", async () => {
    const { serverId, backupId } = await seed();
    vi.spyOn(host.backups, "runJob").mockResolvedValue({ type: "backup:restore" });
    const marks = restoringWhenEnded(serverId);

    const queued = await strategy.restoreBackupViaWorker(backupId, serverId, ["world"], ACTOR);
    await until(async () => (await AsyncJobModel.findById(queued._id).lean())?.status === "done");

    expect(marks).toEqual([null]);
  });

  it("gives the server free before the job reads as failed", async () => {
    const { serverId, backupId } = await seed();
    vi.spyOn(host.backups, "runJob").mockRejectedValue(new Error("bad archive"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const marks = restoringWhenEnded(serverId);

    const queued = await strategy.restoreBackupViaWorker(backupId, serverId, ["world"], ACTOR);
    await until(async () => (await AsyncJobModel.findById(queued._id).lean())?.status === "error");

    expect(marks).toEqual([null]);
  });

  it("is not queued while another restore into the server runs", async () => {
    const { serverId, backupId } = await seed();
    const job = held<import("@/host/types").BackupJobResult>();
    vi.spyOn(host.backups, "runJob").mockReturnValue(job.promise);

    await strategy.restoreBackupViaWorker(backupId, serverId, ["world"], ACTOR);

    await expect(
      strategy.restoreBackupViaWorker(backupId, serverId, ["world"], ACTOR),
    ).rejects.toMatchObject({ statusCode: 409 });
    job.release({ type: "backup:restore" });
  });

  it("names the backup in its job as its record does, whatever case its id was asked with", async () => {
    const { serverId, backupId } = await seed();
    vi.spyOn(host.backups, "runJob").mockResolvedValue({ type: "backup:restore" });

    const queued = await strategy.restoreBackupViaWorker(backupId.toUpperCase(), serverId, ["world"], ACTOR);
    expect(backupId.toUpperCase()).not.toBe(backupId);
    expect((await AsyncJobModel.findById(queued._id).lean())?.payload).toMatchObject({ backupId });
    await until(async () => (await AsyncJobModel.findById(queued._id).lean())?.status === "done");
  });

  it("writes nothing when the server's container runs by the time the job starts", async () => {
    const { serverId, backupId } = await seed();
    const runJob = vi.spyOn(host.backups, "runJob");
    // Stopped when the restore is queued, started from outside the panel
    // before the job begins.
    vi.spyOn(host.containers, "inspect")
      .mockResolvedValueOnce({
        state: { running: false, exitCode: 0, oomKilled: false, status: "exited" },
        labels: {},
      })
      .mockResolvedValue({
        state: { running: true, exitCode: 0, oomKilled: false, status: "running" },
        labels: {},
      });

    const queued = await strategy.restoreBackupViaWorker(backupId, serverId, ["world"], ACTOR);
    await until(async () => (await AsyncJobModel.findById(queued._id).lean())?.status === "error");

    expect(runJob).not.toHaveBeenCalled();
    expect((await AsyncJobModel.findById(queued._id).lean())?.error).toMatch(/running/);
    await until(async () => !(await ServerModel.findById(serverId).lean())?.restoringSince);
  });
});

describe("a restore in the panel's own process", () => {
  it("keeps the server from being started until it has ended", async () => {
    const { serverId, backupId } = await seed();
    const restore = held();
    vi.spyOn(host.backups, "restore").mockReturnValue(restore.promise);

    const restoring = backups.restoreBackup(backupId, serverId);
    await until(async () => !!(await ServerModel.findById(serverId).lean())?.restoringSince);

    await expect(servers.startServer(serverId, ACTOR)).rejects.toThrow(RESTORING);

    restore.release();
    await restoring;
    expect((await ServerModel.findById(serverId).lean())?.restoringSince).toBeUndefined();
  });

  it("is refused while the server's container runs, and writes nothing", async () => {
    const { serverId, backupId } = await seed(true);
    const restore = vi.spyOn(host.backups, "restore");

    await expect(backups.restoreBackup(backupId, serverId)).rejects.toThrow(/running/);
    await expect(
      backups.restoreBackupSelective(backupId, serverId, ["world"]),
    ).rejects.toThrow(/running/);

    expect(restore).not.toHaveBeenCalled();
    expect((await ServerModel.findById(serverId).lean())?.restoringSince).toBeUndefined();
  });

  it("lets the server start again when the restore failed", async () => {
    const { serverId, backupId } = await seed();
    vi.spyOn(host.backups, "restore").mockRejectedValue(new Error("bad archive"));

    await expect(backups.restoreBackup(backupId, serverId)).rejects.toThrow("bad archive");

    expect((await ServerModel.findById(serverId).lean())?.restoringSince).toBeUndefined();
  });
});

describe("a restore that was under way when the panel stopped", () => {
  it("no longer keeps the server from being started after the panel's start", async () => {
    const { serverId } = await seed();
    await ServerModel.updateOne({ _id: serverId }, { $set: { restoringSince: new Date() } });

    await runner.resetStuckJobs();

    expect((await ServerModel.findById(serverId).lean())?.restoringSince).toBeUndefined();
  });
});

describe("the start after the host's boot", () => {
  it("leaves a server alone that a backup is being restored into", async () => {
    const { serverId } = await seed();
    await ServerModel.updateOne(
      { _id: serverId },
      { $set: { restoringSince: new Date(), startOnBoot: true } },
    );
    const { ProjectModel } = await import("@/lib/db/models/project");
    await ProjectModel.collection.insertOne({ name: "P", key: "proj", owner: new mongoose.Types.ObjectId(ACTOR), members: [] });
    vi.spyOn(host.system, "ping").mockResolvedValue(undefined as never);
    vi.spyOn(host.containers, "listRunningServers").mockResolvedValue([]);
    const deploy = vi.spyOn(host.containers, "deploy");
    const start = vi.spyOn(host.containers, "start");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { startServersAfterHostBoot } = await import("@/lib/docker/boot-start");

    await startServersAfterHostBoot(30);

    expect(deploy).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect((await ServerModel.findById(serverId).lean())?.status).toBe("stopped");
    warn.mockRestore();
  });
});
