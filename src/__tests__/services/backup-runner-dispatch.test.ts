import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

vi.mock("node:child_process", () => ({ exec: vi.fn() }));
vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/minecraft-saves", () => ({
  issueMinecraftSaveOn: vi.fn().mockResolvedValue(undefined),
}));

let runner: typeof import("@/lib/workers/backup-runner");
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.AETHERA_WORKER_SCRIPT = "/app/scripts/backup-worker.js";
  runner = await import("@/lib/workers/backup-runner");
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  await (await import("@/lib/db/connection")).connectDB();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await AsyncJobModel.deleteMany({});
});

describe("dispatchBackupJob", () => {
  it("keeps what the job already knows and adds the worker's fields", async () => {
    const job = await AsyncJobModel.create({
      type: "backup:import",
      payload: { actorId: "actor-1" },
    });

    await runner.dispatchBackupJob(String(job._id), "backup:import", {
      tempFilePath: "/data/backup/imports/upload-x.tmp",
      filename: "x.tar.gz",
      importDir: "/data/backup/imports",
    });

    const after = await AsyncJobModel.findById(job._id).lean();
    expect(after?.status).toBe("running");
    expect(after?.payload).toEqual({
      actorId: "actor-1",
      tempFilePath: "/data/backup/imports/upload-x.tmp",
      filename: "x.tar.gz",
      importDir: "/data/backup/imports",
    });
  });

  it("gives a create job the backup it has to mark as finished", async () => {
    const job = await AsyncJobModel.create({
      type: "backup:create",
      payload: { backupId: "b-1", serverId: "s-1", actorId: "actor-1", components: ["world"] },
    });

    await runner.dispatchBackupJob(String(job._id), "backup:create", {
      serverDir: "/data/run/p/s",
      destDir: "/data/backup/s-1",
      filename: "f.tar.gz",
      components: ["world"],
    });

    const after = await AsyncJobModel.findById(job._id).lean();
    expect(after?.payload).toMatchObject({
      backupId: "b-1",
      serverId: "s-1",
      actorId: "actor-1",
      serverDir: "/data/run/p/s",
      filename: "f.tar.gz",
    });
  });
});
