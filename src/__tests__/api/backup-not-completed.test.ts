import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

// A backup whose record is not "completed" may have a partial archive, which
// would write over the server's world: no restore of it starts, by whichever
// route it is asked for. The pages offer none; the panel refuses it as well.

vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: ACTOR }, params }),
}));
// Who may restore is checked elsewhere (backup-routes-authz); here everyone may.
vi.mock("@/lib/services/server-access", () => ({ assertServerPermission: vi.fn(async () => undefined) }));
vi.mock("@/lib/services/backup-access", () => ({
  assertBackupAccess: vi.fn(async () => undefined),
  assertBackupBelongsToServer: vi.fn(async () => undefined),
}));
vi.mock("@/lib/services/project.service", () => ({ logAction: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/services/paperview.service", () => ({
  isPaperviewReady: vi.fn().mockResolvedValue(false),
  uploadBackupToShare: vi.fn(),
}));

const ACTOR = new mongoose.Types.ObjectId().toString();

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let mongo: MongoMemoryServer;
let root: string;
let counter = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-not-completed-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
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

/** A stopped server, and a backup of it whose archive is there but whose record says `status`. */
async function seed(status: "failed" | "in_progress" | "pending") {
  const server = await ServerModel.create({
    name: "Server",
    projectKey: "proj",
    identifier: `mc-${++counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565 + counter,
    memory: 1024,
    status: "stopped",
  });
  const file = path.join(root, "backup", String(server._id), "b.tar.gz");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "part of an archive");
  const backup = await BackupModel.create({
    serverId: server._id,
    name: "Server",
    filename: "b.tar.gz",
    path: file,
    size: 18,
    components: ["world"],
    status,
    strategy: "sync",
    createdBy: ACTOR,
    ...(status === "failed" ? { errorMessage: "tar failed" } : {}),
  });
  return { serverId: String(server._id), backupId: String(backup._id) };
}

function post(url: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, { method: "POST", body: JSON.stringify(body) });
}

describe("a restore of a backup that was not completed", () => {
  it.each(["failed", "in_progress"] as const)("is refused into a server (%s), and nothing is started", async (status) => {
    const { serverId, backupId } = await seed(status);
    const route = await import("@/app/api/backups/[backupId]/restore-to/[serverId]/route");

    const res = await route.POST(post(`/api/backups/${backupId}/restore-to/${serverId}`, { components: ["world"] }), {
      backupId,
      serverId,
    } as never);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "BACKUP_NOT_COMPLETED",
      error: "The backup was not completed, so its archive may be partial: it is not restored",
    });
    expect(await AsyncJobModel.countDocuments({})).toBe(0);
    expect((await ServerModel.findById(serverId).lean())?.restoringSince).toBeFalsy();
  });

  it("is refused by the server's own backup route as well", async () => {
    const { serverId, backupId } = await seed("failed");
    const route = await import("@/app/api/servers/[id]/backups/[backupId]/route");

    const res = await route.POST(post(`/api/servers/${serverId}/backups/${backupId}`, {}), {
      id: serverId,
      backupId,
    } as never);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "BACKUP_NOT_COMPLETED" });
    expect((await ServerModel.findById(serverId).lean())?.restoringSince).toBeFalsy();
  });
});
