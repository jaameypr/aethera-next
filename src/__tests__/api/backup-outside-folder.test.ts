import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";

// A backup record whose file lies outside the backup folder (the folder was
// moved, AETHERA_BACKUP_DIR changed) is never read, restored or shared. It
// can be deleted: the record goes, the file stays where it is, and the answer
// and the log say so. The panel names such records once when it starts.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/services/project.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services/project.service")>()),
  logAction: vi.fn(),
}));

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const OWNER = new mongoose.Types.ObjectId().toString();
let mongo: MongoMemoryServer;
let root: string;
let serverId: string;
let outsideFile: string;
let backupId: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-outside-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
  await (await import("@/lib/db/connection")).connectDB();
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "P",
    key: "proj",
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const { ServerModel } = await import("@/lib/db/models/server");
  const server = await ServerModel.create({
    name: "S",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 1024,
    status: "stopped",
  });
  serverId = String(server._id);
  outsideFile = path.join(root, "old-backup-folder", "b.tar.gz");
  await mkdir(path.dirname(outsideFile), { recursive: true });
  await writeFile(outsideFile, "an archive");
  currentUser = OWNER;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
});

async function outsideRecord(): Promise<string> {
  const { BackupModel } = await import("@/lib/db/models/backup");
  const backup = await BackupModel.create({
    serverId,
    name: "S",
    filename: "b.tar.gz",
    path: outsideFile,
    size: 10,
    components: ["world"],
    status: "completed",
    strategy: "sync",
    createdBy: OWNER,
  });
  return String(backup._id);
}

describe("a backup whose file lies outside the backup folder", () => {
  it("is named in one warning when the panel starts", async () => {
    backupId = await outsideRecord();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { reportBackupsOutsideFolder } = await import("@/lib/services/backup.service");

    try {
      await reportBackupsOutsideFolder();
      const said = warn.mock.calls.map((call) => call.join(" "));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(backupId);
      expect(said[0]).toContain(outsideFile);
    } finally {
      warn.mockRestore();
    }
  });

  it("is not restored", async () => {
    const { restoreBackup } = await import("@/lib/services/backup.service");

    await expect(restoreBackup(backupId, serverId)).rejects.toThrow(/outside the backup directory/);
  });

  it("is deleted as a record; the file stays, and the answer and the log say so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const route = await import("@/app/api/servers/[id]/backups/[backupId]/route");

    let res: Response;
    try {
      res = await route.DELETE(
        new NextRequest(`http://localhost/api/servers/${serverId}/backups/${backupId}`, { method: "DELETE" }),
        { id: serverId, backupId } as unknown as never,
      );
      expect(warn.mock.calls.map((call) => call.join(" ")).join("\n")).toContain(outsideFile);
    } finally {
      warn.mockRestore();
    }

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      fileLeftInPlace: true,
      where: "outside",
      message: expect.stringMatching(/outside the backup folder/),
    });
    const { BackupModel } = await import("@/lib/db/models/backup");
    expect(await BackupModel.findById(backupId)).toBeNull();
    expect((await stat(outsideFile)).isFile()).toBe(true);
  });
});
