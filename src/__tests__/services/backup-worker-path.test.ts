import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createGunzip, createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";

// The backup path that needs no module: the panel hands the work to the
// worker process and writes down what the worker reports. Everything is the
// real thing here, the worker included; only what leaves the panel is not.

const saves = vi.hoisted(() => ({
  issueMinecraftSaveOff: vi.fn().mockResolvedValue(undefined),
  issueMinecraftSaveOn: vi.fn().mockResolvedValue(true),
}));
const discord = vi.hoisted(() => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/paperview.service", () => ({
  isPaperviewReady: vi.fn().mockResolvedValue(false),
  uploadBackupToShare: vi.fn(),
}));
vi.mock("@/lib/services/minecraft-saves", () => saves);
vi.mock("@/lib/services/discord-module.service", () => discord);

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

let strategy: typeof import("@/lib/services/backup-strategy.service");
let runner: typeof import("@/lib/workers/backup-runner");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;

let mongo: MongoMemoryServer;
let root: string;
let dataDir: string;
let backupDir: string;
let counter = 0;

const ACTOR = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-worker-path-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  await mkdir(dataDir, { recursive: true });
  process.env.AETHERA_DATA_DIR = dataDir;
  process.env.AETHERA_BACKUP_DIR = backupDir;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;

  strategy = await import("@/lib/services/backup-strategy.service");
  runner = await import("@/lib/workers/backup-runner");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  await (await import("@/lib/db/connection")).connectDB();
  await BackupModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
  delete process.env.AETHERA_WORKER_SCRIPT;
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await BackupModel.deleteMany({});
  await AsyncJobModel.deleteMany({});
  saves.issueMinecraftSaveOff.mockClear();
  saves.issueMinecraftSaveOn.mockClear();
  discord.sendServerEventToDiscordModule.mockClear();
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
});

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function seedServer(files: Record<string, string>, overrides: Record<string, unknown> = {}) {
  const identifier = `mc-${++counter}`;
  const server = await ServerModel.create({
    name: "My Server!",
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status: "stopped",
    ...overrides,
  });

  const dir = path.join(dataDir, `proj-${identifier}`);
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

async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function namesIn(file: string): Promise<string[]> {
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const extract = tar.extract();
    extract.on("entry", (header, stream, next) => {
      if (header.type === "file") names.push(header.name);
      stream.resume();
      next();
    });
    extract.on("finish", resolve);
    extract.on("error", reject);
    createReadStream(file).pipe(createGunzip()).pipe(extract);
  });
  return names.sort();
}

/** Waits until the job has ended, one way or the other. */
async function jobEnded(jobId: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const job = await AsyncJobModel.findById(jobId).lean();
    if (job && (job.status === "done" || job.status === "error")) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still ${job?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Waits until what the panel does after a create job (saves, notification) has happened. */
async function notified() {
  await vi.waitFor(() => expect(discord.sendServerEventToDiscordModule).toHaveBeenCalled(), {
    timeout: 5_000,
  });
}

describe("a backup created through the worker", () => {
  it("is in progress at once, and completed with its size once the worker is done", async () => {
    const server = await seedServer({
      "world/level.dat": "level",
      "server.properties": "motd=Hi",
      "mods/a.jar": "mod",
    });

    const started = await strategy.createBackupWithStrategy(server.id, ["world", "config"], ACTOR);

    expect(started.status).toBe("in_progress");
    expect(started.strategy).toBe("sync");
    expect(started.path).toBe(path.join(backupDir, server.id, started.filename));
    expect(started.jobId).toBeTruthy();

    const job = await jobEnded(started.jobId!);
    expect(job).toMatchObject({
      status: "done",
      progress: 100,
      message: "Done",
      result: { backupId: String(started._id) },
    });

    const backup = await BackupModel.findById(started._id).lean();
    expect(backup).toMatchObject({ status: "completed", path: started.path });
    expect(backup!.size).toBe((await stat(started.path)).size);
    expect(backup!.size).toBeGreaterThan(0);
    expect(await namesIn(started.path)).toEqual(["server.properties", "world/level.dat"]);
  });

  it("frees the server for the next backup", async () => {
    const server = await seedServer({ "world/level.dat": "level" });

    const first = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    await jobEnded(first.jobId!);
    const second = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    await jobEnded(second.jobId!);

    expect(await BackupModel.countDocuments({ status: "completed" })).toBe(2);
  });

  it("tells Discord, and switches saving back on for a server that was running", async () => {
    const server = await seedServer(
      { "world/level.dat": "level" },
      { status: "running", containerId: "c-1" },
    );

    const started = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    expect(saves.issueMinecraftSaveOff).toHaveBeenCalledWith(server.id);
    await jobEnded(started.jobId!);
    await notified();

    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(server.id);
    expect(discord.sendServerEventToDiscordModule).toHaveBeenCalledWith(
      server.id,
      "BACKUP_COMPLETED",
      "My Server!",
      `Backup "${started.filename}" completed successfully.`,
    );
    expect((await BackupModel.findById(started._id).lean())?.saveOffIssued).toBe(false);
  });

  it("is failed, not left in progress, when the worker cannot be started", async () => {
    process.env.AETHERA_WORKER_SCRIPT = path.join(root, "no-such-worker.js");
    const server = await seedServer(
      { "world/level.dat": "level" },
      { status: "running", containerId: "c-1" },
    );

    const started = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    const job = await jobEnded(started.jobId!);
    await notified();

    expect(job.status).toBe("error");
    expect(job.error).toBeTruthy();
    const backup = await BackupModel.findById(started._id).lean();
    expect(backup?.status).toBe("failed");
    expect(backup?.errorMessage).toBeTruthy();
    expect(backup?.saveOffIssued).toBe(false);
    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(server.id);
    expect(discord.sendServerEventToDiscordModule).toHaveBeenCalledWith(
      server.id,
      "BACKUP_FAILED",
      "My Server!",
      expect.stringMatching(/^Backup failed: /),
    );

    // The server's one slot for a running backup is free again.
    process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
    const next = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    expect((await jobEnded(next.jobId!)).status).toBe("done");
  });

  it("is failed, with the file named, when a file cannot be read to the end; no archive is left", async () => {
    const server = await seedServer(
      { "world/level.dat": "level", "world/broken.dat": "x".repeat(200_000) },
      { status: "running", containerId: "c-1" },
    );
    const before = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = `--require ${path.resolve(__dirname, "../host/fixtures/failing-read.cjs")}`;

    try {
      const started = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
      const job = await jobEnded(started.jobId!);
      await notified();

      expect(job.status).toBe("error");
      const backup = await BackupModel.findById(started._id).lean();
      expect(backup?.status).toBe("failed");
      expect(backup?.errorMessage).toContain("Could not read world/broken.dat");
      expect(backup?.saveOffIssued).toBe(false);
      expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(server.id);
      expect(await exists(started.path)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = before;
    }
  });

  it("that failed half-way leaves no part of its archive behind", async () => {
    const server = await seedServer({ "world/level.dat": "level" });
    const { getLocalHost } = await import("@/lib/hosts");
    const host = getLocalHost();
    // As a worker ended for silence would: half an archive, then nothing.
    const runJob = vi.spyOn(host.backups, "runJob").mockImplementation(async (job) => {
      if (job.type !== "backup:create") throw new Error("unexpected job");
      await mkdir(path.join(backupDir, job.server.id), { recursive: true });
      await writeFile(path.join(backupDir, job.server.id, job.filename), "half an archive");
      throw new Error("The backup worker reported nothing for 30 minutes and was ended");
    });

    try {
      const started = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
      expect((await jobEnded(started.jobId!)).status).toBe("error");
      await notified();

      expect(await exists(started.path)).toBe(false);
      expect((await BackupModel.findById(started._id).lean())?.status).toBe("failed");
    } finally {
      runJob.mockRestore();
    }
  });

  it("is failed when the host is not told where the worker script is", async () => {
    delete process.env.AETHERA_WORKER_SCRIPT;
    const server = await seedServer({ "world/level.dat": "level" });

    const started = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    const job = await jobEnded(started.jobId!);

    expect(job.status).toBe("error");
    expect(job.error).toMatch(/AETHERA_WORKER_SCRIPT/);
    expect((await BackupModel.findById(started._id).lean())?.status).toBe("failed");
  });
});

describe("a backup restored through the worker", () => {
  it("puts the chosen components back into the server's folder", async () => {
    const server = await seedServer({ "world/level.dat": "level", "mods/a.jar": "mod" });
    const created = await strategy.createBackupWithStrategy(server.id, ["world", "mods"], ACTOR);
    await jobEnded(created.jobId!);
    await server.wipe();

    const job = await strategy.restoreBackupViaWorker(String(created._id), server.id, ["world"], ACTOR);
    const ended = await jobEnded(String(job._id));

    expect(ended).toMatchObject({ status: "done", progress: 100, result: {} });
    expect(await server.content("world/level.dat")).toBe("level");
    expect(await server.exists("mods/a.jar")).toBe(false);
  });

  it("ends in an error when the archive is gone", async () => {
    const server = await seedServer({ "world/level.dat": "level" });
    const created = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
    await jobEnded(created.jobId!);
    await rm(created.path);

    const job = await strategy.restoreBackupViaWorker(String(created._id), server.id, ["world"], ACTOR);
    const ended = await jobEnded(String(job._id));

    expect(ended.status).toBe("error");
    expect(ended.error).toBeTruthy();
    expect(ended.message).toBe(ended.error);
  });

  it("is refused for a backup whose record points outside the backup directory", async () => {
    const server = await seedServer({ "world/level.dat": "mine" });
    const outside = path.join(root, "outside.tar.gz");
    await writeTarGz(outside, { "world/level.dat": "theirs" });
    const backup = await BackupModel.create({
      serverId: server.id,
      name: "outside",
      filename: "outside.tar.gz",
      path: outside,
      size: 1,
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: ACTOR,
    });

    await expect(
      strategy.restoreBackupViaWorker(String(backup._id), server.id, ["world"], ACTOR),
    ).rejects.toThrow("Backup path is outside the backup directory");

    expect(await server.content("world/level.dat")).toBe("mine");
    expect(await AsyncJobModel.countDocuments()).toBe(0);
  });
});

describe("a backup imported through the worker", () => {
  it("becomes a backup record that belongs to who uploaded it", async () => {
    const staged = "imports/upload-0f8fad5b-d9cb-469f-a165-70867728950e.tmp";
    await writeTarGz(path.join(backupDir, staged), {
      "world/level.dat": "level",
      "plugins/Essentials.jar": "jar",
    });

    const job = await strategy.importBackupViaWorker(staged, "My World.tar.gz", ACTOR);
    const ended = await jobEnded(String(job._id));

    expect(ended.status).toBe("done");
    const backupId = (ended.result as { backupId: string }).backupId;
    const backup = await BackupModel.findById(backupId).lean();
    expect(backup).toMatchObject({
      name: "My World",
      filename: "My World.tar.gz",
      status: "completed",
      strategy: "import",
    });
    expect([...backup!.components].sort()).toEqual(["plugins", "world"]);
    expect(String(backup!.serverId)).toBe("000000000000000000000000");
    expect(String(backup!.createdBy)).toBe(ACTOR);
    expect(path.dirname(backup!.path)).toBe(path.join(backupDir, "imports"));
    expect(path.basename(backup!.path)).toMatch(/^\d+-My World\.tar\.gz$/);
    expect(backup!.size).toBe((await stat(backup!.path)).size);
    expect(await exists(path.join(backupDir, staged))).toBe(false);
  });

  it("ends in an error for a file that is not in the import folder", async () => {
    const outside = path.join(root, "outside-import.tmp");
    await writeTarGz(outside, { "world/level.dat": "x" });

    const job = await strategy.importBackupViaWorker(outside, "x.tar.gz", ACTOR);
    const ended = await jobEnded(String(job._id));

    expect(ended.status).toBe("error");
    expect(ended.error).toBe("Import source is outside the import directory");
    expect(await BackupModel.countDocuments()).toBe(0);
    expect(await exists(outside)).toBe(true);
  });
});

describe("after the panel was restarted", () => {
  const ZERO = "000000000000000000000000";

  async function seedBackup(fields: Record<string, unknown>) {
    return BackupModel.create({
      serverId: new mongoose.Types.ObjectId(),
      name: "b",
      filename: "b.tar.gz",
      path: path.join(backupDir, ZERO, "b.tar.gz"),
      size: 0,
      components: ["world"],
      createdBy: ACTOR,
      ...fields,
    });
  }

  it("a job that was running is an error", async () => {
    const job = await AsyncJobModel.create({ type: "backup:restore", status: "running", payload: {} });

    await runner.resetStuckJobs();

    expect(await AsyncJobModel.findById(job._id).lean()).toMatchObject({
      status: "error",
      error: "Server restarted while job was in progress",
    });
  });

  it("a backup the worker was making is failed, so the server can be backed up again", async () => {
    const stuck = await seedBackup({ status: "in_progress", strategy: "sync", jobId: "j-1" });

    await runner.resetStuckJobs();

    expect(await BackupModel.findById(stuck._id).lean()).toMatchObject({
      status: "failed",
      errorMessage: "Server restarted while backup was in progress",
    });
    expect(saves.issueMinecraftSaveOn).not.toHaveBeenCalled();
  });

  it("a backup a node was making is failed and marked, so what its job may still finish there is removed when the node is back", async () => {
    const node = new mongoose.Types.ObjectId().toString();
    const onNode = await seedBackup({ status: "in_progress", strategy: "sync", jobId: "j-2", host: node, path: `${ZERO}/b.tar.gz` });
    const here = await seedBackup({ status: "in_progress", strategy: "sync", jobId: "j-3" });

    await runner.resetStuckJobs();

    expect(await BackupModel.findById(onNode._id).lean()).toMatchObject({ status: "failed", archiveLeft: true });
    const local = await BackupModel.findById(here._id).lean();
    expect(local?.status).toBe("failed");
    expect(local?.archiveLeft).toBeFalsy();
  });

  it("a backup the module is making is left to the module", async () => {
    const waiting = await seedBackup({ status: "in_progress", strategy: "async", jobId: "m-1" });

    await runner.resetStuckJobs();

    expect((await BackupModel.findById(waiting._id).lean())?.status).toBe("in_progress");
  });

  it("saving is switched back on where a backup had switched it off", async () => {
    const stuck = await seedBackup({ status: "in_progress", strategy: "sync", saveOffIssued: true });
    const waiting = await seedBackup({ status: "in_progress", strategy: "async", saveOffIssued: true });

    await runner.resetStuckJobs();

    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(String(stuck.serverId));
    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(String(waiting.serverId));
    expect(await BackupModel.findById(stuck._id).lean()).toMatchObject({
      status: "failed",
      saveOffIssued: false,
    });
    expect(await BackupModel.findById(waiting._id).lean()).toMatchObject({
      status: "in_progress",
      saveOffIssued: false,
    });
  });

  it("saving is switched back on for a backup that ended without save-on getting through, and the mark stays while it does not", async () => {
    const failed = await seedBackup({ status: "failed", strategy: "sync", saveOffIssued: true });
    const done = await seedBackup({ status: "completed", strategy: "sync", saveOffIssued: true });
    saves.issueMinecraftSaveOn.mockResolvedValueOnce(false);

    await runner.resetStuckJobs();

    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(String(failed.serverId));
    expect(saves.issueMinecraftSaveOn).toHaveBeenCalledWith(String(done.serverId));
    const marks = [
      (await BackupModel.findById(failed._id).lean())?.saveOffIssued,
      (await BackupModel.findById(done._id).lean())?.saveOffIssued,
    ];
    // The first did not get through, the second did.
    expect(marks.sort()).toEqual([false, true]);
    expect((await BackupModel.findById(failed._id).lean())?.status).toBe("failed");
    expect((await BackupModel.findById(done._id).lean())?.status).toBe("completed");
  });

  it("finished backups are left as they are", async () => {
    const done = await seedBackup({ status: "completed", strategy: "sync" });

    await runner.resetStuckJobs();

    expect((await BackupModel.findById(done._id).lean())?.status).toBe("completed");
  });
});

describe("after the panel was restarted, a job that waited to be started", () => {
  // When this test's process started: a job made before was made by a panel
  // that is gone, as after a restart.
  const before = () => new Date(Date.now() - process.uptime() * 1000 - 1000);

  async function waitingJob(fields: Record<string, unknown>) {
    const { insertedId } = await AsyncJobModel.collection.insertOne({
      type: "backup:restore",
      status: "pending",
      progress: 0,
      message: "Queued",
      payload: {},
      ...fields,
    });
    return insertedId;
  }

  it("is an error, gives back the server it held, and no longer holds an update back", async () => {
    const { countInFlight } = await import("@/lib/services/app-update.service");
    const server = await seedServer({ "a.txt": "a" }, { restoringSince: new Date() });
    const id = await waitingJob({
      payload: { serverId: server.id },
      createdAt: before(),
      updatedAt: before(),
    });
    expect(await countInFlight()).toBe(1);
    expect((await ServerModel.findById(server.id).lean())?.restoringSince).toBeInstanceOf(Date);

    await runner.resetStuckJobs();

    expect(await AsyncJobModel.findById(id).lean()).toMatchObject({
      status: "error",
      error: "The panel restarted before the job started. Nothing was done.",
    });
    expect(await ServerModel.exists({ _id: server.id })).toBeTruthy();
    expect((await ServerModel.findById(server.id).lean())?.restoringSince).toBeFalsy();
    expect(await countInFlight()).toBe(0);
  });

  it("made by this panel since it started is left to be started", async () => {
    const id = await waitingJob({ createdAt: new Date(), updatedAt: new Date() });

    await runner.resetStuckJobs();

    expect((await AsyncJobModel.findById(id).lean())?.status).toBe("pending");
  });
});
