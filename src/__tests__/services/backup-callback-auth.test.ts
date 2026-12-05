import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";

const BACKUP_DIR = path.resolve("/data/backup");

vi.mock("@/lib/services/project.service", () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/paperview.service", () => ({
  isPaperviewReady: vi.fn().mockResolvedValue(false),
  uploadBackupToShare: vi.fn(),
}));
vi.mock("@/lib/services/minecraft-saves", () => ({
  issueMinecraftSaveOff: vi.fn().mockResolvedValue(undefined),
  issueMinecraftSaveOn: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/backup.service", () => ({
  createBackup: vi.fn(),
  assertBackupQuota: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/workers/backup-runner", () => ({
  dispatchBackupJob: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/docker/storage", () => ({
  getBackupDir: vi.fn(() => BACKUP_DIR),
  getServerDataPath: vi.fn(() => os.tmpdir()),
  resolveServerDataPath: vi.fn().mockResolvedValue(os.tmpdir()),
}));

let svc: typeof import("@/lib/services/backup-strategy.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
let mongo: MongoMemoryServer;
const ACTOR = new mongoose.Types.ObjectId().toString();
const fetchMock = vi.fn();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  svc = await import("@/lib/services/backup-strategy.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  InstalledModuleModel = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
  await (await import("@/lib/db/connection")).connectDB();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await BackupModel.deleteMany({});
  await InstalledModuleModel.deleteMany({});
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
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ jobId: "job-1" }), { status: 200 }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

/** Starts an async backup and returns its id plus the token the module was handed. */
async function startAsyncBackup(): Promise<{ backupId: string; token: string }> {
  const server = await ServerModel.create({
    name: "S", projectKey: "p", identifier: `s-${Date.now()}-${Math.random()}`,
    runtime: "minecraft", image: "itzg/minecraft-server", tag: "java21",
    port: 25565, memory: 2048, status: "stopped",
  });
  const backup = await svc.createBackupWithStrategy(String(server._id), ["world"], ACTOR);

  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const sent = JSON.parse(String(init.body)) as { callbackUrl: string; backupId: string };
  const token = new URL(sent.callbackUrl).searchParams.get("token") ?? "";
  return { backupId: String(backup._id), token };
}

async function statusOf(p: Promise<unknown>): Promise<number | "ok"> {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof HttpError) return err.statusCode;
    throw err;
  }
}

const done = (backupId: string, extra: Record<string, unknown> = {}) => ({
  backupId,
  jobId: "job-1",
  status: "completed" as const,
  filename: "x.tar.gz",
  size: 10,
  path: "/aethera/backups/srv/x.tar.gz",
  ...extra,
});

describe("async backup callback", () => {
  it("hands the module a callback URL with a one-time token and stores only its hash", async () => {
    const { backupId, token } = await startAsyncBackup();

    expect(token.length).toBeGreaterThanOrEqual(32);
    const visible = await BackupModel.findById(backupId).lean();
    expect(visible).not.toHaveProperty("callbackTokenHash");
    const stored = await BackupModel.findById(backupId).select("+callbackTokenHash").lean();
    expect(stored?.callbackTokenHash).toBeTruthy();
    expect(stored?.callbackTokenHash).not.toContain(token);
  });

  it("rejects a callback without the token or with a wrong one", async () => {
    const { backupId } = await startAsyncBackup();

    expect(await statusOf(svc.completeAsyncBackup(done(backupId), null))).toBe(401);
    expect(await statusOf(svc.completeAsyncBackup(done(backupId), "wrong"))).toBe(401);
    expect((await BackupModel.findById(backupId).lean())?.status).toBe("in_progress");
  });

  it("answers an unknown backup the same way as a wrong token", async () => {
    const unknown = new mongoose.Types.ObjectId().toString();
    expect(await statusOf(svc.completeAsyncBackup(done(unknown), "whatever"))).toBe(401);
    expect(await statusOf(svc.completeAsyncBackup(done("not-an-id"), "whatever"))).toBe(401);
  });

  it("completes the backup with the right token, once", async () => {
    const { backupId, token } = await startAsyncBackup();

    const backup = await svc.completeAsyncBackup(done(backupId), token);
    expect(backup.status).toBe("completed");
    expect(backup.path).toBe(path.join(BACKUP_DIR, "srv", "x.tar.gz"));

    // The token is spent: a replay cannot rewrite the finished backup.
    expect(
      await statusOf(svc.completeAsyncBackup(done(backupId, { path: "/aethera/backups/other" }), token)),
    ).toBe(401);
    expect((await BackupModel.findById(backupId).lean())?.path).toBe(
      path.join(BACKUP_DIR, "srv", "x.tar.gz"),
    );
  });

  it("refuses a path outside the backup directory", async () => {
    const { backupId, token } = await startAsyncBackup();

    for (const hostile of ["/etc/passwd", "/aethera/backups/../../etc/passwd"]) {
      expect(
        await statusOf(svc.completeAsyncBackup(done(backupId, { path: hostile }), token)),
      ).toBe(400);
    }
    const after = await BackupModel.findById(backupId).lean();
    expect(after?.status).toBe("in_progress");
    expect(after?.path.startsWith(BACKUP_DIR) || after?.path.startsWith("/data/backup")).toBe(true);
  });

  it("stores only http(s) share links", async () => {
    const { backupId, token } = await startAsyncBackup();

    const backup = await svc.completeAsyncBackup(
      done(backupId, { shareUrl: "javascript:alert(1)", shareId: "abc" }),
      token,
    );
    expect(backup.shareUrl).toBeUndefined();
  });

  it("rejects a status it does not know", async () => {
    const { backupId, token } = await startAsyncBackup();
    expect(
      await statusOf(
        svc.completeAsyncBackup({ ...done(backupId), status: "weird" as "completed" }, token),
      ),
    ).toBe(400);
  });

  it("records a failure reported with the right token", async () => {
    const { backupId, token } = await startAsyncBackup();
    const backup = await svc.completeAsyncBackup(
      { backupId, jobId: "job-1", status: "failed", error: "disk full" },
      token,
    );
    expect(backup.status).toBe("failed");
    expect(backup.errorMessage).toBe("disk full");
  });
});
