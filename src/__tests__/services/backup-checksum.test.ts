import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";
import { SHARE_RUNNING } from "@/lib/utils/backup-share";

// Every backup archive gets a SHA-256 when it is made (or imported), on this
// machine with the real worker and host code. A restore checks the archive
// against it before anything is unpacked, a download as it streams; a
// record of before, without one, is restored and downloaded as it always was.

vi.mock("@/lib/services/project.service", () => ({ logAction: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/services/paperview.service", () => ({
  isPaperviewReady: vi.fn().mockResolvedValue(false),
  uploadBackupToShare: vi.fn(),
}));
vi.mock("@/lib/services/minecraft-saves", () => ({
  issueMinecraftSaveOff: vi.fn().mockResolvedValue(undefined),
  issueMinecraftSaveOn: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

let strategy: typeof import("@/lib/services/backup-strategy.service");
let backups: typeof import("@/lib/services/backup.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
let mongo: MongoMemoryServer;
let root: string;
let dataDir: string;
let backupDir: string;
let counter = 0;
const ACTOR = new mongoose.Types.ObjectId().toString();
const ZERO = "000000000000000000000000";

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-checksum-"));
  dataDir = path.join(root, "run");
  backupDir = path.join(root, "backup");
  await mkdir(dataDir, { recursive: true });
  process.env.AETHERA_DATA_DIR = dataDir;
  process.env.AETHERA_BACKUP_DIR = backupDir;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
  strategy = await import("@/lib/services/backup-strategy.service");
  backups = await import("@/lib/services/backup.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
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
  delete process.env.AETHERA_WORKER_SCRIPT;
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  await BackupModel.deleteMany({});
  await AsyncJobModel.deleteMany({});
  await InstalledModuleModel.deleteMany({});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function seedServer(files: Record<string, string>) {
  const identifier = `mc-${++counter}`;
  const server = await ServerModel.create({
    name: "Survival",
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status: "stopped",
  });
  const dir = path.join(dataDir, `proj-${identifier}`);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }
  await mkdir(dir, { recursive: true });
  return { id: String(server._id), dir, content: (file: string) => readFile(path.join(dir, file), "utf-8") };
}

async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function jobEnded(jobId: string) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const job = await AsyncJobModel.findById(jobId).lean();
    if (job && (job.status === "done" || job.status === "error")) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still ${job?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A backup made through the worker, as the page makes one. */
async function madeBackup(serverId: string) {
  const started = await strategy.createBackupWithStrategy(serverId, ["world"], ACTOR);
  expect((await jobEnded(started.jobId!)).status).toBe("done");
  return (await BackupModel.findById(started._id).lean())!;
}

/** Reads a stream to its end: what came, and how it ended. */
/**
 * Paperview's upload as it reads an archive (in order, piece by piece) and
 * asks for a share only once every piece came: what it was given, and
 * whether it asked. Pieces of 16 bytes, so a small archive has many.
 */
function uploadAsPaperview() {
  const seen = { pieces: [] as Uint8Array[], shareAsked: false };
  const upload = async (opts: { size: number; read: (offset: number, length: number) => Promise<Uint8Array> }) => {
    for (let at = 0; at < opts.size; at += 16) seen.pieces.push(await opts.read(at, Math.min(16, opts.size - at)));
    seen.shareAsked = true;
    return { shareUrl: "https://share.example/y", shareId: "y" };
  };
  return { seen, upload };
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<{ bytes: Buffer; error: unknown }> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { bytes: Buffer.concat(parts), error: null };
      parts.push(value);
    }
  } catch (error) {
    return { bytes: Buffer.concat(parts), error };
  }
}

describe("the checksum of a backup, kept when it is made", () => {
  it("is the SHA-256 of the archive the worker wrote", async () => {
    const server = await seedServer({ "world/level.dat": "level" });

    const backup = await madeBackup(server.id);

    expect(backup.sha256).toBe(sha(await readFile(backup.path)));
  });

  it("is kept for a backup made in the panel's own process", async () => {
    const server = await seedServer({ "world/level.dat": "level" });

    const made = await backups.createBackup(server.id, ["world"], ACTOR);

    const backup = await BackupModel.findById(made._id).lean();
    expect(backup?.sha256).toBe(sha(await readFile(backup!.path)));
  });

  it("is kept for an archive imported through the worker", async () => {
    const staged = "imports/upload-0f8fad5b-d9cb-469f-a165-70867728950e.tmp";
    await writeTarGz(path.join(backupDir, staged), { "world/level.dat": "imported" });

    const job = await strategy.importBackupViaWorker(staged, "Imported.tar.gz", ACTOR);
    const ended = await jobEnded(String(job._id));

    expect(ended.status).toBe("done");
    const backup = await BackupModel.findById((ended.result as { backupId: string }).backupId).lean();
    expect(backup?.sha256).toBe(sha(await readFile(backup!.path)));
  });

  it("is kept for an archive imported in the panel's own process", async () => {
    const staged = "imports/upload-1f8fad5b-d9cb-469f-a165-70867728950e.tmp";
    await writeTarGz(path.join(backupDir, staged), { "world/level.dat": "imported" });

    const made = await backups.importBackup(staged, "Direct.tar.gz", ACTOR);

    const backup = await BackupModel.findById(made._id).lean();
    expect(backup?.sha256).toBe(sha(await readFile(backup!.path)));
  });

  describe("for a backup the async-backups module made", () => {
    async function reported(server: { id: string }, file: string) {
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
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ jobId: "job-1" }));
      vi.stubGlobal("fetch", fetchMock);
      const started = await strategy.createBackupWithStrategy(server.id, ["world"], ACTOR);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const token = new URL((JSON.parse(String(init.body)) as { callbackUrl: string }).callbackUrl).searchParams.get("token");
      // The module sends none: the panel works it out on this machine.
      return strategy.completeAsyncBackup(
        {
          backupId: String(started._id),
          jobId: "job-1",
          status: "completed",
          filename: "mod.tar.gz",
          size: 10,
          path: `/aethera/backups/${server.id}/${file}`,
        },
        token,
      );
    }

    const storedSum = async (id: unknown) => (await BackupModel.findById(id).lean())?.sha256;

    it("is worked out on this machine once the module reported it", async () => {
      const server = await seedServer({ "world/level.dat": "level" });
      const file = path.join(backupDir, server.id, "mod.tar.gz");
      await writeTarGz(file, { "world/level.dat": "level" });

      const backup = await reported(server, "mod.tar.gz");

      expect(backup.status).toBe("completed");
      await vi.waitFor(async () => expect(await storedSum(backup._id)).toBe(sha(await readFile(file))));
    });

    it("is worked out after the module has its answer: a large archive does not hold the answer back", async () => {
      // The module's token is spent with its report: an answer that came too
      // late for it would be retried, and the retry refused.
      const server = await seedServer({ "world/level.dat": "level" });
      const file = path.join(backupDir, server.id, "mod.tar.gz");
      await writeTarGz(file, { "world/level.dat": "level" });
      const { getLocalHost } = await import("@/lib/hosts");
      const transfer = getLocalHost().transfer;
      const hashed = transfer.checksumArchive.bind(transfer);
      let hashing!: () => void;
      const slow = new Promise<void>((resolve) => (hashing = resolve));
      vi.spyOn(transfer, "checksumArchive").mockImplementation(async (location) => {
        await slow;
        return hashed(location);
      });

      const backup = await reported(server, "mod.tar.gz");

      expect(backup.status).toBe("completed");
      expect((await BackupModel.findById(backup._id).lean())?.status).toBe("completed");
      expect(await storedSum(backup._id)).toBeUndefined();
      hashing();
      await vi.waitFor(async () => expect(await storedSum(backup._id)).toBe(sha(await readFile(file))));
    });

    it("is left out, and the backup completed all the same, when it cannot be worked out", async () => {
      const server = await seedServer({ "world/level.dat": "level" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const backup = await reported(server, "not-there.tar.gz");

      expect(backup.status).toBe("completed");
      await vi.waitFor(() => expect(warn.mock.calls.some((call) => String(call[0]).includes("checksum"))).toBe(true));
      const stored = await BackupModel.findById(backup._id).lean();
      expect(stored?.status).toBe("completed");
      expect(stored?.sha256).toBeUndefined();
    });
  });
});

describe("a backup whose archive changed after it was made", () => {
  async function changed() {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    // Another archive in its place, a whole one that would unpack well.
    await rm(backup.path);
    await writeTarGz(backup.path, { "world/level.dat": "altered" });
    await writeFile(path.join(server.dir, "world/level.dat"), "current");
    return { server, backup };
  }

  it("is not restored through the worker: the job fails before anything is unpacked, and the server is free", async () => {
    const { server, backup } = await changed();

    const job = await strategy.restoreBackupViaWorker(String(backup._id), server.id, ["world"], ACTOR);
    const ended = await jobEnded(String(job._id));

    expect(ended.status).toBe("error");
    expect(ended.error).toBe(ARCHIVE_CHANGED);
    expect(await server.content("world/level.dat")).toBe("current");
    expect((await ServerModel.findById(server.id).lean())?.restoringSince).toBeFalsy();
  });

  it("is not restored in the panel's own process either", async () => {
    const { server, backup } = await changed();

    await expect(backups.restoreBackup(String(backup._id), server.id, ACTOR)).rejects.toThrow(ARCHIVE_CHANGED);

    expect(await server.content("world/level.dat")).toBe("current");
    expect((await ServerModel.findById(server.id).lean())?.restoringSince).toBeFalsy();
  });

  it("is said to have failed to the page that named its download, and to nobody else", async () => {
    // The browser shows a download that broke off as failed; the page asks.
    const { backup } = await changed();
    const { downloadOutcome } = await import("@/lib/services/backup-download-outcome");
    const ticket = "0f8fad5b-d9cb-469f-a165-70867728950e";

    const opened = await backups.openBackupDownload(String(backup._id), ACTOR, ticket);
    expect(downloadOutcome(ACTOR, ticket)).toEqual({ state: "running" });
    const { error } = await drain(opened.stream);

    expect(error).toMatchObject({ message: ARCHIVE_CHANGED });
    expect(downloadOutcome(ACTOR, ticket)).toEqual({ state: "failed", error: ARCHIVE_CHANGED });
    expect(downloadOutcome(ZERO, ticket)).toEqual({ state: "unknown" });
  });

  it("is not shared: read once as it is uploaded, its last piece never goes, and no share is asked for", async () => {
    // Not hashed whole first: a share sent again and again would read the
    // archive again and again, before any limit.
    const { backup } = await changed();
    const paperview = await import("@/lib/services/paperview.service");
    const { getLocalHost } = await import("@/lib/hosts");
    const hashed = vi.spyOn(getLocalHost().transfer, "checksumArchive");
    vi.mocked(paperview.isPaperviewReady).mockResolvedValueOnce(true);
    const { seen, upload } = uploadAsPaperview();
    vi.mocked(paperview.uploadBackupToShare).mockImplementationOnce(upload as never);

    await expect(strategy.shareBackup(String(backup._id), false, ACTOR)).rejects.toMatchObject({
      message: ARCHIVE_CHANGED,
      statusCode: 409,
    });

    const size = (await readFile(backup.path)).byteLength;
    expect(seen.pieces.length).toBeGreaterThan(1);
    expect(seen.pieces.reduce((sum, piece) => sum + piece.byteLength, 0)).toBeLessThan(size);
    expect(seen.shareAsked).toBe(false);
    expect(hashed).not.toHaveBeenCalled();
    expect((await BackupModel.findById(backup._id).lean())?.shareUrl).toBeUndefined();
    hashed.mockRestore();
  });

  it("is not shared when it changes while it is uploaded either", async () => {
    // A check before the upload, and an upload of what is there after it,
    // would share the new file as the one that was made.
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    const paperview = await import("@/lib/services/paperview.service");
    vi.mocked(paperview.isPaperviewReady).mockResolvedValueOnce(true);
    let shareAsked = false;
    vi.mocked(paperview.uploadBackupToShare).mockImplementationOnce((async (opts: {
      size: number;
      read: (offset: number, length: number) => Promise<Uint8Array>;
    }) => {
      for (let at = 0; at < opts.size; at += 16) {
        await opts.read(at, Math.min(16, opts.size - at));
        if (at === 0) {
          // After its first piece, the rest of the file becomes another's, of the same size.
          const now = await readFile(backup.path);
          now.fill(0x41, 16);
          await writeFile(backup.path, now);
        }
      }
      shareAsked = true;
      return { shareUrl: "https://share.example/z", shareId: "z" };
    }) as never);

    await expect(strategy.shareBackup(String(backup._id), false, ACTOR)).rejects.toMatchObject({ message: ARCHIVE_CHANGED });
    expect(shareAsked).toBe(false);
    expect((await BackupModel.findById(backup._id).lean())?.shareUrl).toBeUndefined();
  });

  it("is downloaded with an error at its end, and its last bytes held back", async () => {
    // Should it change after the check (or a node hash one thing and send
    // another), the stream itself is checked as well.
    const { backup } = await changed();

    const opened = await backups.openBackupDownload(String(backup._id), ACTOR);
    const { bytes, error } = await drain(opened.stream);

    expect(error).toMatchObject({ message: ARCHIVE_CHANGED });
    expect(bytes.byteLength).toBeLessThan(opened.size);
  });
});

describe("a backup that is as it was made", () => {
  it("is restored and downloaded whole", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    await writeFile(path.join(server.dir, "world/level.dat"), "current");

    const job = await strategy.restoreBackupViaWorker(String(backup._id), server.id, ["world"], ACTOR);
    expect((await jobEnded(String(job._id))).status).toBe("done");
    expect(await server.content("world/level.dat")).toBe("made");

    const opened = await backups.openBackupDownload(String(backup._id), ACTOR);
    const { bytes, error } = await drain(opened.stream);
    expect(error).toBeNull();
    expect(sha(bytes)).toBe(backup.sha256);
  });

  it("is shared once at a time: a share sent again while one runs is refused, not read again", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    const paperview = await import("@/lib/services/paperview.service");
    vi.mocked(paperview.uploadBackupToShare).mockClear();
    vi.mocked(paperview.isPaperviewReady).mockResolvedValue(true);
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered = false;
    vi.mocked(paperview.uploadBackupToShare).mockImplementationOnce((async () => {
      entered = true;
      await gate;
      return { shareUrl: "https://share.example/first", shareId: "first" };
    }) as never);

    const first = strategy.shareBackup(String(backup._id), false, ACTOR);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      await expect(strategy.shareBackup(String(backup._id), true, ACTOR)).rejects.toMatchObject({
        message: SHARE_RUNNING,
        statusCode: 409,
        code: "SHARE_RUNNING",
      });
      expect(paperview.uploadBackupToShare).toHaveBeenCalledTimes(1);

      release();
      expect((await first).shareUrl).toBe("https://share.example/first");
      vi.mocked(paperview.uploadBackupToShare).mockResolvedValueOnce({ shareUrl: "https://share.example/again", shareId: "again" } as never);
      expect((await strategy.shareBackup(String(backup._id), true, ACTOR)).shareUrl).toBe("https://share.example/again");
    } finally {
      // Nothing of this test is left for the next one.
      release();
      await first.catch(() => {});
      vi.mocked(paperview.isPaperviewReady).mockReset();
      vi.mocked(paperview.uploadBackupToShare).mockReset();
    }
  });

  it("is shared with the bytes of its archive, read once, as it is uploaded", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    const paperview = await import("@/lib/services/paperview.service");
    vi.mocked(paperview.isPaperviewReady).mockResolvedValueOnce(true);
    const { seen, upload } = uploadAsPaperview();
    vi.mocked(paperview.uploadBackupToShare).mockImplementationOnce(upload as never);

    expect((await strategy.shareBackup(String(backup._id), false, ACTOR)).shareUrl).toBe("https://share.example/y");
    expect(seen.shareAsked).toBe(true);
    expect(sha(Buffer.concat(seen.pieces))).toBe(backup.sha256);
  });

  it("may be downloaded and shared", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    const paperview = await import("@/lib/services/paperview.service");
    vi.mocked(paperview.isPaperviewReady).mockResolvedValueOnce(true);
    vi.mocked(paperview.uploadBackupToShare).mockResolvedValueOnce({ shareUrl: "https://share.example/x", shareId: "x" } as never);

    await expect(backups.checkBackupDownload(String(backup._id), ACTOR)).resolves.toBeUndefined();
    expect((await strategy.shareBackup(String(backup._id), false, ACTOR)).shareUrl).toBe("https://share.example/x");
  });

  it("is said to have been downloaded whole to the page that named its download; one cancelled is let go", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    const { downloadOutcome } = await import("@/lib/services/backup-download-outcome");
    const whole = "1f8fad5b-d9cb-469f-a165-70867728950e";
    const cancelled = "2f8fad5b-d9cb-469f-a165-70867728950e";

    const { error } = await drain((await backups.openBackupDownload(String(backup._id), ACTOR, whole)).stream);
    expect(error).toBeNull();
    expect(downloadOutcome(ACTOR, whole)).toEqual({ state: "done" });

    await (await backups.openBackupDownload(String(backup._id), ACTOR, cancelled)).stream.cancel();
    expect(downloadOutcome(ACTOR, cancelled)).toEqual({ state: "unknown" });
  });
});

describe("a backup of before, without a checksum", () => {
  async function oldRecord(server: { id: string }) {
    const file = path.join(backupDir, server.id, "old.tar.gz");
    await writeTarGz(file, { "world/level.dat": "old" });
    const backup = await BackupModel.create({
      serverId: server.id,
      name: "old",
      filename: "old.tar.gz",
      path: file,
      size: (await readFile(file)).byteLength,
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: ACTOR,
    });
    expect(backup.toObject()).not.toHaveProperty("sha256");
    return { backup, file };
  }

  it("is restored through the worker as before", async () => {
    const server = await seedServer({ "world/level.dat": "current" });
    const { backup } = await oldRecord(server);

    const job = await strategy.restoreBackupViaWorker(String(backup._id), server.id, ["world"], ACTOR);

    expect((await jobEnded(String(job._id))).status).toBe("done");
    expect(await server.content("world/level.dat")).toBe("old");
  });

  it("is restored in the panel's own process as before", async () => {
    const server = await seedServer({ "world/level.dat": "current" });
    const { backup } = await oldRecord(server);

    await backups.restoreBackup(String(backup._id), server.id, ACTOR);

    expect(await server.content("world/level.dat")).toBe("old");
  });

  it("is downloaded as before", async () => {
    const server = await seedServer({});
    const { backup, file } = await oldRecord(server);

    const opened = await backups.openBackupDownload(String(backup._id), ACTOR);
    const { bytes, error } = await drain(opened.stream);

    expect(error).toBeNull();
    expect(bytes.equals(await readFile(file))).toBe(true);
  });

  it("is restored even when its archive changed: there is nothing to compare it with", async () => {
    const server = await seedServer({ "world/level.dat": "current" });
    const { backup, file } = await oldRecord(server);
    await rm(file);
    await writeTarGz(file, { "world/level.dat": "replaced" });

    const job = await strategy.restoreBackupViaWorker(String(backup._id), server.id, ["world"], ACTOR);

    expect((await jobEnded(String(job._id))).status).toBe("done");
    expect(await server.content("world/level.dat")).toBe("replaced");
  });
});

describe("a completed backup on this machine without a checksum, when the panel starts", () => {
  // Those v1.3.0 completed at its first start (the v1.2 worker made them),
  // those of before, and a module's whose checksum the panel stopped in.
  async function withoutSum(server: { id: string }, fields: Record<string, unknown> = {}) {
    const file = path.join(backupDir, server.id, `old-${++counter}.tar.gz`);
    await writeTarGz(file, { "world/level.dat": "old" });
    const backup = await BackupModel.create({
      serverId: server.id,
      name: "old",
      filename: path.basename(file),
      path: file,
      size: (await readFile(file)).byteLength,
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: ACTOR,
      ...fields,
    });
    return { id: backup._id, file };
  }
  const storedSum = async (id: unknown) => (await BackupModel.findById(id).lean())?.sha256;
  let pauseMs: number;
  beforeEach(() => {
    pauseMs = strategy.checksumPass.pauseMs;
    strategy.checksumPass.pauseMs = 0;
  });
  afterEach(() => {
    strategy.checksumPass.pauseMs = pauseMs;
  });

  it("gets the checksum of its archive as it is now, one backup after the other", async () => {
    const server = await seedServer({});
    const first = await withoutSum(server);
    const second = await withoutSum(server, { strategy: "async" });

    await strategy.keepMissingChecksums();

    expect(await storedSum(first.id)).toBe(sha(await readFile(first.file)));
    expect(await storedSum(second.id)).toBe(sha(await readFile(second.file)));
  });

  it("is checked from then on: an archive changed after that is not restored", async () => {
    const server = await seedServer({ "world/level.dat": "current" });
    const { id, file } = await withoutSum(server);
    await strategy.keepMissingChecksums();
    await rm(file);
    await writeTarGz(file, { "world/level.dat": "replaced" });

    const job = await strategy.restoreBackupViaWorker(String(id), server.id, ["world"], ACTOR);

    expect((await jobEnded(String(job._id))).error).toBe(ARCHIVE_CHANGED);
    expect(await server.content("world/level.dat")).toBe("current");
  });

  it("leaves one with a checksum as it is, and asks nothing of a backup that is not completed or not here", async () => {
    const server = await seedServer({});
    const kept = await withoutSum(server, { sha256: "a".repeat(64) });
    const running = await withoutSum(server, { status: "in_progress" });
    const onNode = await withoutSum(server, { host: "65f0000000000000000000a1" });
    const { getLocalHost } = await import("@/lib/hosts");
    const asked = vi.spyOn(getLocalHost().transfer, "checksumArchive");

    await strategy.keepMissingChecksums();

    expect(asked).not.toHaveBeenCalled();
    expect(await storedSum(kept.id)).toBe("a".repeat(64));
    expect(await storedSum(running.id)).toBeUndefined();
    expect(await storedSum(onNode.id)).toBeUndefined();
  });

  it("goes on past an archive that is gone: that backup stays without one, and is tried again at the next start", async () => {
    const server = await seedServer({});
    const gone = await withoutSum(server);
    await rm(gone.file);
    const there = await withoutSum(server);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await strategy.keepMissingChecksums();

    expect(await storedSum(gone.id)).toBeUndefined();
    expect(await storedSum(there.id)).toBe(sha(await readFile(there.file)));
    expect(warn.mock.calls.some((call) => String(call[0]).includes("checksum"))).toBe(true);
  });

  it("pauses after each archive, so the disk is not read without a break beside the servers on it", async () => {
    // After an update every archive of before has none: read back to back,
    // they would take the disk from the servers for as long as all take.
    strategy.checksumPass.pauseMs = 150;
    const server = await seedServer({});
    for (let i = 0; i < 3; i++) await withoutSum(server);
    const { getLocalHost } = await import("@/lib/hosts");
    const transfer = getLocalHost().transfer;
    const hashed = transfer.checksumArchive.bind(transfer);
    const asked: number[] = [];
    vi.spyOn(transfer, "checksumArchive").mockImplementation(async (location) => {
      asked.push(performance.now());
      return hashed(location);
    });

    await strategy.keepMissingChecksums();

    expect(asked).toHaveLength(3);
    for (let i = 1; i < asked.length; i++) expect(asked[i] - asked[i - 1]).toBeGreaterThanOrEqual(140);
  });

  it("says once that an archive is gone or outside the backup folder, tries again at each start, and forgets it once it is there", async () => {
    const server = await seedServer({});
    const gone = await withoutSum(server);
    const kept = await readFile(gone.file);
    await rm(gone.file);
    const outside = await withoutSum(server, { path: path.join(os.tmpdir(), "not-a-backup.tar.gz") });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { getLocalHost } = await import("@/lib/hosts");
    const asked = vi.spyOn(getLocalHost().transfer, "checksumArchive");
    const saidOf = (id: unknown) => warn.mock.calls.filter((call) => call.map(String).join(" ").includes(String(id))).length;

    await strategy.keepMissingChecksums();
    await strategy.keepMissingChecksums();
    await strategy.keepMissingChecksums();

    expect(saidOf(gone.id)).toBe(1);
    expect(saidOf(outside.id)).toBe(1);
    expect(asked.mock.calls.filter(([location]) => location.endsWith(path.basename(gone.file)))).toHaveLength(3);

    await writeFile(gone.file, kept);
    await strategy.keepMissingChecksums();
    const stored = await BackupModel.findById(gone.id).lean();
    expect(stored?.sha256).toBe(sha(kept));
    expect(stored?.checksumMissedAt).toBeUndefined();
  });

  it("does not put its checksum over a record whose archive was changed meanwhile", async () => {
    // A backup deleted, or one whose file a restore copy replaced, while its
    // archive was hashed: what was hashed is no longer the record's archive.
    const server = await seedServer({});
    const { id } = await withoutSum(server);
    const { getLocalHost } = await import("@/lib/hosts");
    const transfer = getLocalHost().transfer;
    const hashed = transfer.checksumArchive.bind(transfer);
    vi.spyOn(transfer, "checksumArchive").mockImplementation(async (location) => {
      const sum = await hashed(location);
      await BackupModel.updateOne({ _id: id }, { $set: { path: path.join(backupDir, server.id, "elsewhere.tar.gz") } });
      return sum;
    });

    await strategy.keepMissingChecksums();

    expect(await storedSum(id)).toBeUndefined();
  });
});

describe("the checksum a record keeps", () => {
  it("is 64 lowercase hex characters or nothing", async () => {
    const fields = {
      serverId: ZERO,
      name: "x",
      filename: "x.tar.gz",
      path: path.join(backupDir, ZERO, "x.tar.gz"),
      components: ["world" as const],
      createdBy: ACTOR,
    };
    await expect(BackupModel.create({ ...fields, sha256: "A".repeat(64) })).rejects.toThrow();
    await expect(BackupModel.create({ ...fields, sha256: "a".repeat(63) })).rejects.toThrow();
    expect((await BackupModel.create({ ...fields, sha256: "a".repeat(64) })).sha256).toBe("a".repeat(64));
  });
});

describe("a backup that is moved back in the moment it is restored (#140)", () => {
  /**
   * What moving the target's backups back does to a backup: its archive is
   * under another name, its record says so, the old one is gone. Done when the
   * restore asks to claim its server: it has read the record, has no job yet.
   */
  async function movedWhenClaiming(
    server: { id: string; dir: string },
    backup: { _id: mongoose.Types.ObjectId; path: string },
    times = 1,
  ) {
    const { rename } = await import("node:fs/promises");
    const moved = path.join(path.dirname(backup.path), "moved-back.tar.gz");
    const real = ServerModel.findOneAndUpdate.bind(ServerModel);
    let left = times;
    // The claim is a query with .lean(): the move happens as it is run.
    const spy = vi.spyOn(ServerModel, "findOneAndUpdate").mockImplementation(((...args: unknown[]) => {
      const query = (real as (...a: unknown[]) => { lean: <T>() => Promise<T> })(...args);
      if (left <= 0) return query;
      left--;
      return {
        lean: async () => {
          // To and fro, when it is moved more than once.
          const now = (await BackupModel.findById(backup._id).lean())!.path!;
          const to = now === moved ? backup.path : moved;
          await rename(now, to);
          await BackupModel.updateOne({ _id: backup._id }, { $set: { path: to } });
          return query.lean();
        },
      };
    }) as never);
    return { moved, done: () => spy.mockRestore() };
  }

  it("is restored from where the archive is now, in the job", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    await writeFile(path.join(server.dir, "world/level.dat"), "current");
    const race = await movedWhenClaiming(server, backup);
    try {
      const job = await strategy.restoreBackupViaWorker(String(backup._id), server.id, ["world"], ACTOR);
      const ended = await jobEnded(String(job._id));
      expect(ended.status).toBe("done");
    } finally {
      race.done();
    }
    expect(await server.content("world/level.dat")).toBe("made");
  });

  it("is restored from where the archive is now, in the panel's own process", async () => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    await writeFile(path.join(server.dir, "world/level.dat"), "current");
    const race = await movedWhenClaiming(server, backup);
    try {
      await backups.restoreBackup(String(backup._id), server.id, ACTOR);
    } finally {
      race.done();
    }
    expect(await server.content("world/level.dat")).toBe("made");
    expect((await ServerModel.findById(server.id).lean())?.restoringSince).toBeFalsy();
  });

  it.each([
    ["the job", (id: string, server: string) => strategy.restoreBackupViaWorker(id, server, ["world"], ACTOR)],
    ["the panel's own process", (id: string, server: string) => backups.restoreBackup(id, server, ACTOR)],
  ])("is refused (409), and the server as it was, when it is moved at every try (%s)", async (_way, restore) => {
    const server = await seedServer({ "world/level.dat": "made" });
    const backup = await madeBackup(server.id);
    await writeFile(path.join(server.dir, "world/level.dat"), "current");
    const race = await movedWhenClaiming(server, backup, 100);
    try {
      const refused = await restore(String(backup._id), server.id).then(() => null, (err: Error) => err);
      expect(refused).toMatchObject({ statusCode: 409, code: "BACKUP_MOVED", message: "The backup was moved; try again" });
    } finally {
      race.done();
    }
    expect(await server.content("world/level.dat")).toBe("current");
    expect((await ServerModel.findById(server.id).lean())?.restoringSince).toBeFalsy();
  });
});
