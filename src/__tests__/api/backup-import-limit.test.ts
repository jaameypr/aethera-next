import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import tar from "tar-stream";

// Each user may import so much in all (an admins' setting, 50 GiB unless set).
// What counts: the backups they imported, their uploads in pieces by the size
// each declared, and their downloads under way. An upload or download that
// would take them past the limit is refused before anything of it is stored,
// whether it is sent alone, beside others at once, or started again; one that
// brings more than it declared is stopped.

const paperview = vi.hoisted(() => ({
  downloadFromPaperview: vi.fn(),
  isPaperviewReady: vi.fn(async () => false),
  uploadBackupToShare: vi.fn(),
}));
vi.mock("@/lib/services/paperview.service", () => paperview);

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

const ALICE = new mongoose.Types.ObjectId().toString();
const BOB = new mongoose.Types.ObjectId().toString();
const GiB = 1024 * 1024 * 1024;

type Handler = (req: NextRequest, params: never) => Promise<Response>;
let chunkRoute: { POST: Handler; DELETE: Handler };
let importRoute: { POST: Handler; GET: Handler };
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;
let imports: typeof import("@/lib/services/backup-imports.service");
let mongo: MongoMemoryServer;
let root: string;
let importDir: string;
let workerBefore: string | undefined;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-import-limit-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backups");
  workerBefore = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
  importDir = path.join(root, "backups", "imports");

  await (await import("@/lib/db/connection")).connectDB();
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  chunkRoute = (await import("@/app/api/backups/import/chunk/route")) as never;
  importRoute = (await import("@/app/api/backups/import/route")) as never;
  imports = await import("@/lib/services/backup-imports.service");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
  if (workerBefore === undefined) delete process.env.AETHERA_WORKER_SCRIPT;
  else process.env.AETHERA_WORKER_SCRIPT = workerBefore;
});

beforeEach(async () => {
  // What a test before started has ended: no turn, import or download is left.
  await vi.waitFor(() => expect(imports?.openImports?.() ?? 0).toBe(0), { timeout: 15_000 });
  paperview.downloadFromPaperview.mockReset();
  await rm(importDir, { recursive: true, force: true });
  await BackupModel.deleteMany({});
  await AsyncJobModel.deleteMany({});
  await SystemSettingsModel.collection.deleteMany({});
});

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

const id = (n: number) => `aaaaaaaa-0000-0000-0000-${String(n).padStart(12, "0")}`;

async function piece(
  user: string,
  uploadId: string,
  offset: number,
  declared: number,
  body: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Response> {
  currentUser = user;
  return chunkRoute.POST(
    new NextRequest("http://localhost/api/backups/import/chunk", {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-upload-id": uploadId,
        "x-upload-offset": String(offset),
        "x-upload-size": String(declared),
      },
      body,
      duplex: "half",
    } as never),
    {} as never,
  );
}

async function cancel(user: string, uploadId: string): Promise<Response> {
  currentUser = user;
  return chunkRoute.DELETE(
    new NextRequest("http://localhost/api/backups/import/chunk", {
      method: "DELETE",
      headers: { "x-upload-id": uploadId },
    }),
    {} as never,
  );
}

async function post(user: string, body: unknown): Promise<Response> {
  currentUser = user;
  return importRoute.POST(
    new NextRequest("http://localhost/api/backups/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    {} as never,
  );
}

async function usage(user: string): Promise<{ stored: number; inProgress: number; limit: number }> {
  currentUser = user;
  const res = await importRoute.GET(new NextRequest("http://localhost/api/backups/import"), {} as never);
  expect(res.status).toBe(200);
  return res.json();
}

/** Sets the limit as an admin's save leaves it in the database. */
async function limitIs(bytes: number): Promise<void> {
  await SystemSettingsModel.collection.updateOne(
    { key: "system" },
    { $set: { importLimitBytes: bytes } },
    { upsert: true },
  );
}

/** A backup the user imported before, of `size` bytes. */
async function imported(user: string, size: number) {
  return BackupModel.create({
    serverId: new mongoose.Types.ObjectId("000000000000000000000000"),
    name: "old",
    filename: "old.tar.gz",
    path: path.join(importDir, `${Date.now()}-old.tar.gz`),
    size,
    components: ["world"],
    status: "completed",
    strategy: "import",
    createdBy: new mongoose.Types.ObjectId(user),
  });
}

const bytes = (n: number, v = 1) => new Uint8Array(n).fill(v);

/** A small backup archive. */
function tarGz(entries: Record<string, string> = { "world/level.dat": "level" }): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const pack = tar.pack();
    const parts: Buffer[] = [];
    pack.on("data", (chunk: Buffer) => parts.push(chunk));
    pack.on("end", () => resolve(new Uint8Array(gzipSync(Buffer.concat(parts)))));
    pack.on("error", reject);
    for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
    pack.finalize();
  });
}

async function filesIn(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => [] as string[]);
}

async function jobEnded(jobId: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const job = await AsyncJobModel.findById(jobId).lean();
    if (job && (job.status === "done" || job.status === "error")) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still ${job?.status}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A body that counts how much of it was read. */
function countedBody(size: number) {
  const read = { bytes: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        read.bytes += size;
        controller.enqueue(bytes(size));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, read };
}

/** A download from Paperview that brings `parts`, saying `size` (or no size). */
function download(parts: Uint8Array[], size?: number) {
  let cancelled = false;
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]);
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  paperview.downloadFromPaperview.mockResolvedValueOnce({
    body,
    filename: "shared.tar.gz",
    ...(size !== undefined ? { size } : {}),
  });
  return { cancelled: () => cancelled };
}

// ---------------------------------------------------------------------------

describe("the import limit of a user", () => {
  it("is 50 GiB until an admin sets one, and is said to the user with what they have", async () => {
    expect(await usage(ALICE)).toEqual({ stored: 0, inProgress: 0, limit: 50 * GiB });

    await imported(ALICE, 30);
    await limitIs(100);
    expect((await piece(ALICE, id(1), 0, 20, bytes(5))).status).toBe(200);

    expect(await usage(ALICE)).toEqual({ stored: 30, inProgress: 20, limit: 100 });
    // Another user's imports are theirs.
    expect(await usage(BOB)).toEqual({ stored: 0, inProgress: 0, limit: 100 });
  });
});

describe("an upload in pieces", () => {
  it("is refused before anything of it is stored when its declared size would take the user past the limit", async () => {
    await limitIs(100);
    await imported(ALICE, 60);

    const answer = await piece(ALICE, id(1), 0, 41, bytes(10));

    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ code: "IMPORT_LIMIT", limit: 100, used: 60 });
    expect(await filesIn(importDir)).toEqual([]);
    // What fits is taken; another user has the whole limit.
    expect((await piece(ALICE, id(2), 0, 40, bytes(10))).status).toBe(200);
    expect((await piece(BOB, id(3), 0, 100, bytes(10))).status).toBe(200);
  });

  it("of a user at the limit is refused before its body is read", async () => {
    await limitIs(100);
    await imported(ALICE, 100);
    const body = countedBody(10);

    const answer = await piece(ALICE, id(1), 0, 10, body.stream);

    expect(answer.status).toBe(413);
    expect((await answer.json()).code).toBe("IMPORT_LIMIT");
    expect(body.read.bytes).toBe(0);
  });

  it("counts the other uploads by their declared size, not by what has arrived of them", async () => {
    await limitIs(100);
    expect((await piece(ALICE, id(1), 0, 60, bytes(1))).status).toBe(200);

    expect((await piece(ALICE, id(2), 0, 41, bytes(1))).status).toBe(413);
    expect((await piece(ALICE, id(2), 0, 40, bytes(1))).status).toBe(200);
    expect((await piece(ALICE, id(3), 0, 1, bytes(1))).status).toBe(413);
  });

  it("lets only as many in as fit when several start at once", async () => {
    await limitIs(100);

    const answers = await Promise.all([1, 2, 3, 4].map((n) => piece(ALICE, id(n), 0, 40, bytes(4))));

    const statuses = answers.map((a) => a.status).sort();
    expect(statuses).toEqual([200, 200, 413, 413]);
    for (const refused of answers.filter((a) => a.status === 413)) {
      expect((await refused.json()).code).toBe("IMPORT_LIMIT");
    }
    expect((await usage(ALICE)).inProgress).toBe(80);
  });

  it("never grows past the size its first piece declared, and keeps that size", async () => {
    await limitIs(1000);
    expect((await piece(ALICE, id(1), 0, 10, bytes(6))).status).toBe(200);

    const past = await piece(ALICE, id(1), 6, 10, bytes(6));
    expect(past.status).toBe(413);
    expect((await past.json()).code).toBe("TOO_LARGE");

    // A piece that declares another size is refused, at the start or later.
    expect((await piece(ALICE, id(1), 6, 500, bytes(6))).status).toBe(400);
    expect((await piece(ALICE, id(1), 0, 500, bytes(6))).status).toBe(400);
    // A first piece larger than it declares is refused.
    expect((await piece(ALICE, id(2), 0, 5, bytes(6))).status).toBe(413);

    expect((await usage(ALICE)).inProgress).toBe(10);
    expect((await piece(ALICE, id(1), 6, 10, bytes(4))).status).toBe(200);
  });

  it("counts while it waits, and goes on where it stands; started again, it is checked against the others", async () => {
    await limitIs(100);
    expect((await piece(ALICE, id(1), 0, 60, bytes(10))).status).toBe(200);
    // Idle for two hours: no longer open, but still the user's.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of await filesIn(importDir)) await utimes(path.join(importDir, name), twoHoursAgo, twoHoursAgo);

    expect((await piece(ALICE, id(2), 0, 50, bytes(1))).status).toBe(413);
    expect((await piece(ALICE, id(1), 10, 60, bytes(10))).status).toBe(200);

    // Started again from 0, it takes its own size again: the others leave room for it.
    expect((await piece(ALICE, id(2), 0, 40, bytes(1))).status).toBe(200);
    expect((await piece(ALICE, id(1), 0, 60, bytes(10))).status).toBe(200);
    expect((await piece(ALICE, id(1), 0, 61, bytes(10))).status).toBe(413);
  });

  it("is let go by a cancel, and what it took is free again", async () => {
    await limitIs(100);
    expect((await piece(ALICE, id(1), 0, 60, bytes(10))).status).toBe(200);
    expect((await piece(ALICE, id(2), 0, 50, bytes(1))).status).toBe(413);

    expect((await cancel(ALICE, id(1))).status).toBe(204);

    expect(await filesIn(importDir)).toEqual([]);
    expect((await piece(ALICE, id(2), 0, 50, bytes(1))).status).toBe(200);
    // Another user's cancel under the same id touches nothing of it.
    expect((await cancel(BOB, id(2))).status).toBe(204);
    expect((await usage(ALICE)).inProgress).toBe(50);
  });

  it("is imported as a backup of the user's; while it is imported it counts and takes no piece, then its backup counts", async () => {
    const archive = await tarGz();
    await limitIs(archive.byteLength + 10);
    expect((await piece(ALICE, id(1), 0, archive.byteLength, archive)).status).toBe(200);

    const finished = await post(ALICE, { uploadId: id(1), filename: "My World.tar.gz" });
    expect(finished.status).toBe(202);
    const { jobId } = (await finished.json()) as { jobId: string };

    // The import runs: the upload is the user's still, and takes nothing more.
    expect((await piece(ALICE, id(1), 0, archive.byteLength, archive)).status).toBe(409);
    expect((await cancel(ALICE, id(1))).status).toBe(409);
    expect((await piece(ALICE, id(2), 0, 11, bytes(1))).status).toBe(413);
    // A second finish is given the same job.
    expect(await (await post(ALICE, { uploadId: id(1), filename: "My World.tar.gz" })).json()).toMatchObject({ jobId });

    const job = await jobEnded(jobId);
    expect(job.status).toBe("done");
    const backup = await BackupModel.findById((job.result as { backupId: string }).backupId).lean();
    expect(backup).toMatchObject({ strategy: "import", filename: "My World.tar.gz" });
    expect(String(backup!.createdBy)).toBe(ALICE);

    // Once it has ended, the upload is gone and the backup counts in its place.
    await vi.waitFor(() => expect(imports.openImports()).toBe(0));
    expect((await filesIn(importDir)).filter((name) => name.startsWith("upload-"))).toEqual([]);
    expect(await usage(ALICE)).toMatchObject({ stored: backup!.size, inProgress: 0 });
  });

  it("is not imported before all of it has arrived", async () => {
    await limitIs(1000);
    expect((await piece(ALICE, id(1), 0, 10, bytes(6))).status).toBe(200);

    expect((await post(ALICE, { uploadId: id(1), filename: "x.tar.gz" })).status).toBe(409);
    expect(await AsyncJobModel.countDocuments()).toBe(0);
  });

  it("of a failed import is removed, and frees what it took", async () => {
    await limitIs(1000);
    expect((await piece(ALICE, id(1), 0, 10, bytes(10, 7))).status).toBe(200);

    const { jobId } = await (await post(ALICE, { uploadId: id(1), filename: "x.tar.gz" })).json();
    expect((await jobEnded(jobId)).status).toBe("error");

    await vi.waitFor(() => expect(imports.openImports()).toBe(0));
    expect(await filesIn(importDir)).toEqual([]);
    expect(await usage(ALICE)).toMatchObject({ stored: 0, inProgress: 0 });
  });

  it("is refused by a limit of 0: imports are off", async () => {
    await limitIs(0);

    const answer = await piece(ALICE, id(1), 0, 0, new Uint8Array(0));

    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ code: "IMPORT_LIMIT", limit: 0, error: "Backup imports are switched off" });
  });
});

describe("a download from Paperview", () => {
  it("of a user at the limit is refused before Paperview is asked", async () => {
    await limitIs(100);
    await imported(ALICE, 100);

    const answer = await post(ALICE, { url: "http://pv/shares/abc" });

    expect(answer.status).toBe(413);
    expect((await answer.json()).code).toBe("IMPORT_LIMIT");
    expect(paperview.downloadFromPaperview).not.toHaveBeenCalled();
  });

  it("that says it is larger than the room left is refused before a byte of it is read", async () => {
    await limitIs(100);
    await imported(ALICE, 50);
    const source = download([bytes(60)], 60);

    const answer = await post(ALICE, { url: "http://pv/shares/abc" });

    expect(answer.status).toBe(413);
    expect((await answer.json()).code).toBe("IMPORT_LIMIT");
    expect(source.cancelled()).toBe(true);
    expect(await filesIn(importDir)).toEqual([]);
  });

  it("that brings more than it said is stopped, and leaves nothing", async () => {
    await limitIs(1000);
    download([bytes(10), bytes(10)], 10);

    const answer = await post(ALICE, { url: "http://pv/shares/abc" });

    expect(answer.status).toBe(413);
    expect((await answer.json()).code).toBe("TOO_LARGE");
    expect(await filesIn(importDir)).toEqual([]);
    await vi.waitFor(() => expect(imports.openImports()).toBe(0));
    expect((await usage(ALICE)).inProgress).toBe(0);
  });

  it("that says no size takes the room left, and is stopped when it brings more", async () => {
    await limitIs(100);
    await imported(ALICE, 70);
    download([bytes(20), bytes(20)]);

    const answer = await post(ALICE, { url: "http://pv/shares/abc" });

    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ code: "IMPORT_LIMIT", limit: 100, used: 70 });
    expect(await filesIn(importDir)).toEqual([]);
  });

  it("that says no size is held to what one upload may hold, where that is less than the room left", async () => {
    await limitIs(1000);
    process.env.AETHERA_MAX_UPLOAD_BYTES = "30";
    try {
      download([bytes(20), bytes(20)]);

      const answer = await post(ALICE, { url: "http://pv/shares/abc" });

      expect(answer.status).toBe(413);
      expect((await answer.json()).code).toBe("TOO_LARGE");
      expect(await filesIn(importDir)).toEqual([]);
    } finally {
      delete process.env.AETHERA_MAX_UPLOAD_BYTES;
    }
  });

  it("counts while it arrives and while it is imported; then its backup counts", async () => {
    const archive = await tarGz();
    await limitIs(archive.byteLength + 50);
    // The download waits after its first bytes until the test lets it go on.
    let goOn!: () => void;
    const held = new Promise<void>((resolve) => (goOn = resolve));
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(archive.subarray(0, 10));
          return;
        }
        await held;
        controller.enqueue(archive.subarray(10));
        controller.close();
      },
    });
    paperview.downloadFromPaperview.mockResolvedValueOnce({ body, filename: "shared.tar.gz", size: archive.byteLength });

    const started = post(ALICE, { url: "http://pv/shares/abc" });
    try {
      await vi.waitFor(async () => expect((await usage(ALICE)).inProgress).toBe(archive.byteLength));
      expect((await piece(ALICE, id(1), 0, 51, bytes(1))).status).toBe(413);
    } finally {
      // Let go even when the test fails: a download held forever holds the tests after it.
      goOn();
    }

    const answer = await started;
    expect(answer.status).toBe(202);
    const job = await jobEnded((await answer.json()).jobId);
    expect(job.status).toBe("done");
    await vi.waitFor(() => expect(imports.openImports()).toBe(0));
    const backup = await BackupModel.findOne({ strategy: "import" }).lean();
    expect(await usage(ALICE)).toMatchObject({ stored: backup!.size, inProgress: 0 });
  });
});

describe("the import limit setting", () => {
  it("is a whole number of bytes from 0, kept for all users", async () => {
    for (const wrong of [-1, 1.5, "100", null, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) {
      await expect(imports.setImportLimit(wrong)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await imports.getImportLimit()).toBe(imports.IMPORT_LIMIT_DEFAULT_BYTES);

    expect(await imports.setImportLimit(5 * GiB)).toBe(5 * GiB);
    expect(await imports.getImportLimit()).toBe(5 * GiB);
    expect(await imports.setImportLimit(0)).toBe(0);
    expect(await imports.getImportLimit()).toBe(0);
  });

  it("is told to the admins with each user's total", async () => {
    await limitIs(1000);
    await imported(ALICE, 30);
    await imported(ALICE, 12);
    await imported(BOB, 7);
    expect((await piece(BOB, id(1), 0, 100, bytes(1))).status).toBe(200);
    const CAROL = new mongoose.Types.ObjectId().toString();

    expect(await imports.importTotals([ALICE, BOB, CAROL])).toEqual({
      [ALICE]: { stored: 42, inProgress: 0 },
      [BOB]: { stored: 7, inProgress: 100 },
      [CAROL]: { stored: 0, inProgress: 0 },
    });
  });
});

describe("the import folder", () => {
  it("takes no piece from another user, who is answered as for an unknown upload", async () => {
    await limitIs(1000);
    expect((await piece(ALICE, id(1), 0, 10, bytes(2))).status).toBe(200);

    const answer = await piece(BOB, id(1), 2, 10, bytes(1));
    const unknown = await piece(BOB, id(9), 2, 10, bytes(1));

    expect(answer.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect((await filesIn(importDir)).sort()).toEqual([`upload-${ALICE}-${id(1)}.json`, `upload-${ALICE}-${id(1)}.tmp`]);
    expect((await post(BOB, { uploadId: id(1), filename: "x.tar.gz" })).status).toBe(400);
  });

  it("refuses an upload id in capitals: on some file systems it names the same file", async () => {
    await limitIs(1000);
    expect((await piece(ALICE, id(1).toUpperCase(), 0, 10, bytes(1))).status).toBe(400);
  });

  it("holds the uploads of the users side by side", async () => {
    await limitIs(1000);
    await mkdir(importDir, { recursive: true });
    expect((await piece(ALICE, id(1), 0, 10, bytes(1))).status).toBe(200);
    expect((await piece(BOB, id(1), 0, 10, bytes(1))).status).toBe(200);

    expect((await filesIn(importDir)).sort()).toEqual(
      [
        `upload-${ALICE}-${id(1)}.json`,
        `upload-${ALICE}-${id(1)}.tmp`,
        `upload-${BOB}-${id(1)}.json`,
        `upload-${BOB}-${id(1)}.tmp`,
      ].sort(),
    );
  });
});
