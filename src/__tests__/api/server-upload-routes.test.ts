import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import archiver from "archiver";
import { overlappingZip } from "../host/overlap-zip";
import { receiveMargin } from "@/host/limits";

// A server's file arrives in pieces in the panel's staging and is put in
// place by a job once all of it is there. Every request checks the user's
// permission on the server before anything else; an upload of another user
// or of another server is answered as one that is not there. A hand-over that
// fails for a reason a later finish can mend keeps the staged file; one that
// no finish can mend removes it.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The free space of a disk as it is, unless a test says the disk is all but full.
let diskFull = false;
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const statfs = (async (...args: Parameters<typeof real.statfs>) => {
    const seen = await real.statfs(...args);
    return diskFull ? { ...seen, bavail: 1, bsize: 4096 } : seen;
  }) as typeof real.statfs;
  return { ...real, statfs, default: { ...real, statfs } };
});

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");
const FULL_DISK = path.resolve(__dirname, "../host/fixtures/full-disk.cjs");
const NO_ROOM = path.resolve(__dirname, "../host/fixtures/no-room.cjs");
/**
 * NODE_OPTIONS that load `file` into the worker first. Quoted, so a path with
 * a space stays one path; within the quotes a backslash escapes, as in JSON.
 */
const preload = (file: string) => `--require ${JSON.stringify(file)}`;

// The panel's store as it is, unless a test makes its next use fail.
let storeFails = false;
/** A node whose servers this machine's host stands in for (see hostFor below). */
const NODE = "0123456789abcdef01234567";
vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    hostFor: (record: { host?: string | null } | null | undefined) =>
      record?.host === NODE ? real.getLocalHost() : real.hostFor(record),
    panelStore: () => {
      if (storeFails) {
        storeFails = false;
        throw new Error("The store cannot be opened");
      }
      return real.panelStore();
    },
  };
});

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

/** Owns the project: may do everything. */
const ALICE = new mongoose.Types.ObjectId().toString();
/** May handle the files of both servers. */
const BOB = new mongoose.Types.ObjectId().toString();
/** May use the console of server A, not its files. */
const CAROL = new mongoose.Types.ObjectId().toString();
const MiB = 1024 * 1024;

type Handler = (req: NextRequest, params: never) => Promise<Response>;
let uploadRoute: { PUT: Handler; GET: Handler; DELETE: Handler };
let finishRoute: { POST: Handler };
let jobRoute: { GET: Handler };
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let uploads: typeof import("@/lib/services/server-uploads.service");
let mongo: MongoMemoryServer;
let root: string;
let staging: string;
let restores: string;
let serverA: string;
let serverB: string;
let folderA: string;
let folderB: string;
let workerBefore: string | undefined;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-server-uploads-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backups");
  workerBefore = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
  staging = path.join(root, "run", ".uploads-in-pieces");
  restores = path.join(root, "backups", "restores");
  folderA = path.join(root, "run", "proj-mc");
  folderB = path.join(root, "run", "proj-mc2");

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "P",
    key: "proj",
    owner: new mongoose.Types.ObjectId(ALICE),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  uploadRoute = (await import("@/app/api/servers/[id]/uploads/[uploadId]/route")) as never;
  finishRoute = (await import("@/app/api/servers/[id]/uploads/[uploadId]/finish/route")) as never;
  jobRoute = (await import("@/app/api/jobs/[jobId]/route")) as never;
  uploads = await import("@/lib/services/server-uploads.service");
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
  storeFails = false;
  diskFull = false;
  await ServerModel.deleteMany({});
  await AsyncJobModel.deleteMany({});
  await BackupModel.deleteMany({});
  await rm(staging, { recursive: true, force: true });
  await rm(restores, { recursive: true, force: true });
  for (const folder of [folderA, folderB]) {
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
  }
  const base = {
    name: "S",
    projectKey: "proj",
    runtime: "minecraft" as const,
    image: "itzg/minecraft-server",
    tag: "stable",
    memory: 1024,
    status: "stopped" as const,
    access: [
      { userId: new mongoose.Types.ObjectId(BOB), permissions: ["server.files"] },
      { userId: new mongoose.Types.ObjectId(CAROL), permissions: ["server.console"] },
    ],
  };
  serverA = String((await ServerModel.create({ ...base, identifier: "mc", port: 25565 }))._id);
  serverB = String((await ServerModel.create({ ...base, identifier: "mc2", port: 25566 }))._id);
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Every hand-over has ended and let go of its upload.
  await vi.waitFor(() => expect(uploads.openHandOvers()).toBe(0));
});

// ---------------------------------------------------------------------------
// Requests as the browser makes them
// ---------------------------------------------------------------------------

const url = (server: string, id: string, rest = "") => `http://localhost/api/servers/${server}/uploads/${id}${rest}`;

function piece(
  user: string,
  server: string,
  id: string,
  offset: number,
  body: Uint8Array | ReadableStream<Uint8Array>,
  size: number,
  headers: Record<string, string | null> = {},
): Promise<Response> {
  currentUser = user;
  const all: Record<string, string> = {
    "content-type": "application/octet-stream",
    "x-upload-offset": String(offset),
    "x-upload-size": String(size),
    "x-upload-purpose": "file",
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) delete all[name];
    else all[name] = value;
  }
  const req = new NextRequest(url(server, id), { method: "PUT", headers: all, body, duplex: "half" } as never);
  return uploadRoute.PUT(req, { id: server, uploadId: id } as never);
}

function state(user: string, server: string, id: string): Promise<Response> {
  currentUser = user;
  return uploadRoute.GET(new NextRequest(url(server, id)), { id: server, uploadId: id } as never);
}

function cancel(user: string, server: string, id: string): Promise<Response> {
  currentUser = user;
  return uploadRoute.DELETE(new NextRequest(url(server, id), { method: "DELETE" }), { id: server, uploadId: id } as never);
}

function finish(user: string, server: string, id: string, body: unknown = { path: "big.bin" }): Promise<Response> {
  currentUser = user;
  const req = new NextRequest(url(server, id, "/finish"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return finishRoute.POST(req, { id: server, uploadId: id } as never);
}

interface Job {
  type: string;
  status: string;
  progress: number;
  message: string;
  result: Record<string, unknown> | null;
  error: string | null;
}

async function jobOf(user: string, jobId: string): Promise<Job> {
  currentUser = user;
  const res = await jobRoute.GET(new NextRequest(`http://localhost/api/jobs/${jobId}`), { jobId } as never);
  expect(res.status).toBe(200);
  return (await res.json()) as Job;
}

/** The job once it has ended, as its user sees it. */
async function ended(user: string, jobId: string): Promise<Job> {
  const until = Date.now() + 20_000;
  for (;;) {
    const job = await jobOf(user, jobId);
    if (job.status === "done" || job.status === "error") return job;
    if (Date.now() > until) throw new Error(`job ${jobId} still ${job.status}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Sends the whole of `data` in pieces of 5 MiB, each taken. */
async function send(
  user: string,
  server: string,
  id: string,
  data: Uint8Array,
  headers: Record<string, string> = {},
): Promise<void> {
  let offset = 0;
  do {
    const part = data.subarray(offset, offset + 5 * MiB);
    const res = await piece(user, server, id, offset, part, data.byteLength, headers);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ size: offset + part.byteLength });
    offset += part.byteLength;
  } while (offset < data.byteLength);
}

async function startFinish(user: string, server: string, id: string, body?: unknown): Promise<string> {
  const res = await finish(user, server, id, body);
  expect(res.status).toBe(202);
  const { jobId } = (await res.json()) as { jobId: string };
  expect(typeof jobId).toBe("string");
  return jobId;
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Every file in the staging folder with what it holds. */
async function staged(): Promise<Record<string, string>> {
  const names = await readdir(staging).catch(() => [] as string[]);
  const all: Record<string, string> = {};
  for (const name of names) all[name] = sha(await readFile(path.join(staging, name)));
  return all;
}

async function stagedOf(user: string, id: string): Promise<string[]> {
  return Object.keys(await staged()).filter((name) => name.startsWith(`upload-${user}-${id}`));
}

async function stagedBytes(user: string, id: string): Promise<number> {
  return (await readFile(path.join(staging, `upload-${user}-${id}.tmp`))).byteLength;
}

/** Holds the next hand-over to a host until `release` is called. */
async function holdHandOver() {
  const { getLocalHost } = await import("@/lib/hosts");
  const files = getLocalHost().files;
  const original = files.uploadStream.bind(files);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  vi.spyOn(files, "uploadStream").mockImplementationOnce(async (...args) => {
    reach();
    await gate;
    return original(...args);
  });
  return { release, reached };
}

/** Holds every hand-over to a host until `release` is called. */
async function holdAllHandOvers() {
  const { getLocalHost } = await import("@/lib/hosts");
  const files = getLocalHost().files;
  const original = files.uploadStream.bind(files);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  vi.spyOn(files, "uploadStream").mockImplementation(async (...args) => {
    held++;
    await gate;
    return original(...args);
  });
  return { release, held: () => held };
}

/** Makes the upload's last piece older than an upload stays open without one. */
async function makeIdle(user: string, id: string): Promise<void> {
  const long = new Date(Date.now() - 31 * 60 * 1000);
  await utimes(path.join(staging, `upload-${user}-${id}.tmp`), long, long);
}

// ---------------------------------------------------------------------------

describe("a server upload in pieces", () => {
  it("takes the pieces of a 12 MiB file and puts it in place on finish, with the same SHA-256", async () => {
    const data = randomBytes(12 * MiB);
    const id = randomUUID();
    await send(ALICE, serverA, id, data);
    expect(await (await state(ALICE, serverA, id)).json()).toEqual({ size: 12 * MiB });

    const jobId = await startFinish(ALICE, serverA, id, { path: "world/big.bin" });
    const job = await ended(ALICE, jobId);

    expect(job).toMatchObject({ type: "upload:finish", status: "done", progress: 100, result: { path: "world/big.bin" } });
    expect(sha(await readFile(path.join(folderA, "world", "big.bin")))).toBe(sha(data));
    expect(await stagedOf(ALICE, id)).toEqual([]);
    const record = await AsyncJobModel.findById(jobId).lean();
    expect(record!.payload).toEqual({ actorId: ALICE, serverId: serverA, uploadId: id, purpose: "file" });
  });

  it("puts an empty file in place", async () => {
    const id = randomUUID();
    const first = await piece(ALICE, serverA, id, 0, new Uint8Array(0), 0);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ size: 0 });

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, { path: "empty.txt" }));

    expect(job).toMatchObject({ status: "done", result: { path: "empty.txt" } });
    expect((await readFile(path.join(folderA, "empty.txt"))).byteLength).toBe(0);
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("refuses a piece, GET, DELETE and finish of a user without server.files (403), on every piece", async () => {
    const id = randomUUID();
    const data = randomBytes(10);
    // Bob may handle the files when the upload starts ...
    expect((await piece(BOB, serverA, id, 0, data.subarray(0, 4), 10)).status).toBe(200);
    // ... and not any more for its next piece.
    await ServerModel.updateOne(
      { _id: serverA },
      { $set: { access: [{ userId: new mongoose.Types.ObjectId(BOB), permissions: ["server.console"] }] } },
    );

    for (const user of [BOB, CAROL]) {
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled++;
            controller.enqueue(data.subarray(4));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const answer = await piece(user, serverA, id, 4, body, 10);
      expect(answer.status).toBe(403);
      expect(pulled).toBe(0); // nothing of the body was read
      expect((await state(user, serverA, id)).status).toBe(403);
      expect((await cancel(user, serverA, id)).status).toBe(403);
      expect((await finish(user, serverA, id)).status).toBe(403);
    }

    expect(await stagedBytes(BOB, id)).toBe(4);
    expect(await AsyncJobModel.countDocuments()).toBe(0);
  });

  it("refuses a piece with an id that is no upload's or a purpose it does not know before it reads the body, after the permission", async () => {
    const upper = "ABCDEF00-0000-4000-8000-00000000000A";
    const unread = () => {
      const counted = { pulled: 0 };
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            counted.pulled++;
            controller.enqueue(randomBytes(4));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return { body, counted };
    };

    for (const [user, id, purpose, status] of [
      [ALICE, upper, "file", 400],
      [ALICE, randomUUID(), "worlds", 400],
      [CAROL, upper, "world", 403],
    ] as const) {
      const { body, counted } = unread();
      const res = await piece(user, serverA, id, 0, body, 4, { "x-upload-purpose": purpose });
      expect(res.status).toBe(status);
      expect(counted.pulled).toBe(0);
    }
    expect(await staged()).toEqual({});
  });

  it("answers 404 for another user's upload id and for the upload of another server, and changes nothing", async () => {
    const open = randomUUID(); // half sent
    const whole = randomUUID(); // all sent
    const data = randomBytes(10);
    expect((await piece(ALICE, serverA, open, 0, data.subarray(0, 4), 10)).status).toBe(200);
    await send(ALICE, serverA, whole, data);
    const before = await staged();
    expect(Object.keys(before)).toHaveLength(4);

    const noSuchUpload = async (res: Response) => {
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "No such upload" });
    };
    for (const id of [open, whole]) {
      // Bob, who may handle the files of both servers, under Alice's ids.
      await noSuchUpload(await state(BOB, serverA, id));
      await noSuchUpload(await cancel(BOB, serverA, id));
      await noSuchUpload(await finish(BOB, serverA, id));
      // Alice, under the other server.
      await noSuchUpload(await state(ALICE, serverB, id));
      await noSuchUpload(await cancel(ALICE, serverB, id));
      await noSuchUpload(await finish(ALICE, serverB, id));
    }
    // A piece goes to Bob's own uploads, where there is none of that id.
    expect((await piece(BOB, serverA, open, 4, data.subarray(4), 10)).status).toBe(404);
    // A piece of Alice's upload under the other server is refused by the staging.
    expect((await piece(ALICE, serverB, open, 4, data.subarray(4), 10)).status).toBe(400);

    expect(await staged()).toEqual(before);
    expect(await AsyncJobModel.countDocuments()).toBe(0);
    expect(await readdir(folderB)).toEqual([]);
    expect(await (await state(ALICE, serverA, open)).json()).toEqual({ size: 4 });
  });

  it("refuses a finish before all pieces arrived", async () => {
    const id = randomUUID();
    expect((await piece(ALICE, serverA, id, 0, randomBytes(4), 10)).status).toBe(200);

    const res = await finish(ALICE, serverA, id);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "Not all of the upload has arrived" });
    expect(await AsyncJobModel.countDocuments()).toBe(0);
    expect(await stagedBytes(ALICE, id)).toBe(4);
  });

  it("refuses a finish without a path of 1 to 4096 characters (400), and keeps the upload", async () => {
    const id = randomUUID();
    await send(ALICE, serverA, id, randomBytes(10));

    for (const body of [{}, { path: "" }, { path: 7 }, { path: "a".repeat(4097) }, null]) {
      expect((await finish(ALICE, serverA, id, body)).status).toBe(400);
    }

    expect(await AsyncJobModel.countDocuments()).toBe(0);
    expect(await stagedBytes(ALICE, id)).toBe(10);
  });

  it("returns the running job for a second finish, and 404 after the first succeeded", async () => {
    const id = randomUUID();
    const data = randomBytes(1000);
    await send(ALICE, serverA, id, data);
    const hold = await holdHandOver();

    // Two at once start one hand-over.
    const [first, second] = await Promise.all([finish(ALICE, serverA, id), finish(ALICE, serverA, id)]);
    expect([first.status, second.status]).toEqual([202, 202]);
    const { jobId } = (await first.json()) as { jobId: string };
    expect(await second.json()).toEqual({ jobId });
    await hold.reached;
    expect(await startFinish(ALICE, serverA, id)).toBe(jobId);
    expect(await AsyncJobModel.countDocuments({ type: "upload:finish" })).toBe(1);

    hold.release();
    expect(await ended(ALICE, jobId)).toMatchObject({ status: "done" });

    const after = await finish(ALICE, serverA, id);
    expect(after.status).toBe(404);
    expect(await after.json()).toMatchObject({ error: "No such upload" });
    expect(sha(await readFile(path.join(folderA, "big.bin")))).toBe(sha(data));
  });

  it("keeps the staged file when the hand-over fails for a moving server, and finishes it on a second finish", async () => {
    const { SERVER_MOVING_MESSAGE } = await import("@/lib/services/server-move-gate");
    const id = randomUUID();
    const data = randomBytes(3 * MiB);
    await send(ALICE, serverA, id, data);
    await ServerModel.updateOne(
      { _id: serverA },
      { $set: { move: { id: new mongoose.Types.ObjectId(), to: new mongoose.Types.ObjectId().toString(), since: new Date() } } },
    );

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id));

    // The code lets the page say it in the user's language.
    expect(failed).toMatchObject({
      status: "error",
      error: SERVER_MOVING_MESSAGE,
      result: { canRetry: true, code: "SERVER_MOVING" },
    });
    expect(await stagedBytes(ALICE, id)).toBe(data.byteLength);
    expect(await (await state(ALICE, serverA, id)).json()).toEqual({ size: data.byteLength });
    expect(await readdir(folderA)).toEqual([]);

    await ServerModel.updateOne({ _id: serverA }, { $unset: { move: 1 } });
    const done = await ended(ALICE, await startFinish(ALICE, serverA, id));

    expect(done).toMatchObject({ status: "done", result: { path: "big.bin" } });
    expect(sha(await readFile(path.join(folderA, "big.bin")))).toBe(sha(data));
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("removes the staged file when the host refuses the name (a path leading out)", async () => {
    const id = randomUUID();
    await send(ALICE, serverA, id, randomBytes(100));

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, { path: "../outside.bin" }));

    expect(job).toMatchObject({ status: "error", result: { canRetry: false, code: "OUTSIDE_SERVER_DIR" } });
    expect(job.error).toBeTruthy();
    expect(job.error).not.toContain(root);
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect((await state(ALICE, serverA, id)).status).toBe(404);
    expect(await readdir(path.join(root, "run"))).not.toContain("outside.bin");
  });

  it("removes the staged file of a server deleted before finish, with a clear message", async () => {
    const id = randomUUID();
    await send(ALICE, serverA, id, randomBytes(100));
    // The server is deleted after the finish was let in, before its hand-over.
    const create = AsyncJobModel.create.bind(AsyncJobModel);
    vi.spyOn(AsyncJobModel, "create").mockImplementationOnce((async (doc: unknown) => {
      await ServerModel.deleteOne({ _id: serverA });
      return create(doc as never);
    }) as never);

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id));

    expect(job).toMatchObject({ status: "error", error: "Server not found", result: { canRetry: false, code: "SERVER_NOT_FOUND" } });
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("names a host that cannot be reached during the hand-over for the page, and keeps the staged file", async () => {
    const { HostError } = await import("@/host/errors");
    const { getLocalHost } = await import("@/lib/hosts");
    const id = randomUUID();
    await send(ALICE, serverA, id, randomBytes(100));
    vi.spyOn(getLocalHost().files, "uploadStream").mockRejectedValueOnce(
      new HostError("HOST_UNREACHABLE", "The node cannot be reached"),
    );

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id));

    expect(job).toMatchObject({
      status: "error",
      error: "The node cannot be reached",
      result: { canRetry: true, code: "HOST_UNREACHABLE" },
    });
    expect(await stagedBytes(ALICE, id)).toBe(100);
  });

  it("names a folder where the file is to go for the page (NOT_A_PLAIN_FILE), and leaves the folder", async () => {
    await mkdir(path.join(folderA, "big.bin", "inside"), { recursive: true });
    const id = randomUUID();
    await send(ALICE, serverA, id, randomBytes(100));

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id));

    expect(job).toMatchObject({ status: "error", result: { code: "NOT_A_PLAIN_FILE" } });
    expect(await readdir(path.join(folderA, "big.bin"))).toEqual(["inside"]);
  });

  it("names a panel's disk without room for an upload for the page (NO_DISK_ROOM), and stages nothing", async () => {
    diskFull = true;
    const res = await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 4);
    diskFull = false;

    expect(res.status).toBe(400);
    // No numbers: how much the panel's disk holds is not the user's to know.
    expect(await res.json()).toEqual({ error: "Not enough free space for this upload", code: "NO_DISK_ROOM" });
    expect(await staged()).toEqual({});
  });

  it("names the most an upload may hold as a size, with the limit for the page", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(3 * MiB);
    try {
      const res = await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 3 * MiB + 1);

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "A file may be at most 3 MiB", code: "TOO_LARGE", limit: 3 * MiB });
    } finally {
      delete process.env.AETHERA_MAX_UPLOAD_BYTES;
    }
    expect(await staged()).toEqual({});
  });

  it("lets go of the upload and ends the job when its hand-over fails to start", async () => {
    const id = randomUUID();
    const data = randomBytes(100);
    await send(ALICE, serverA, id, data);
    // The store fails for the first time after the job was made.
    const create = AsyncJobModel.create.bind(AsyncJobModel);
    vi.spyOn(AsyncJobModel, "create").mockImplementationOnce((async (doc: unknown) => {
      const job = await create(doc as never);
      storeFails = true;
      return job;
    }) as never);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id));

    expect(storeFails).toBe(false); // it did fail
    expect(failed).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(uploads.openHandOvers()).toBe(0);
    expect(await stagedBytes(ALICE, id)).toBe(data.byteLength);
    logged.mockRestore();
    // Nothing holds the upload: it is finished on the next try.
    expect(await ended(ALICE, await startFinish(ALICE, serverA, id))).toMatchObject({ status: "done" });
    expect(sha(await readFile(path.join(folderA, "big.bin")))).toBe(sha(data));
  });

  it("finishes again, with the bytes arriving, an upload whose hand-over the panel stopped in", async () => {
    const id = randomUUID();
    const data = randomBytes(2 * MiB);
    await send(ALICE, serverA, id, data);
    // The hand-over stops half way, as the panel's process does when it is restarted.
    const { getLocalHost } = await import("@/lib/hosts");
    const files = getLocalHost().files;
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let die!: (err: Error) => void;
    const dead = new Promise<never>((_resolve, reject) => (die = reject));
    vi.spyOn(files, "uploadStream").mockImplementationOnce(async () => {
      reach();
      return dead;
    });
    const stopped = await startFinish(ALICE, serverA, id);
    await reached;

    // The panel starts anew: nothing of the hand-over is held, its job is reset.
    (globalThis as { __aetheraUploadHandOvers?: Map<string, unknown> }).__aetheraUploadHandOvers!.clear();
    await (await import("@/lib/workers/backup-runner")).resetStuckJobs();
    // What the stopped hand-over says as it ends is only logged.
    vi.spyOn(console, "error").mockImplementation(() => {});
    die(new Error("The process is gone"));

    expect(await ended(ALICE, stopped)).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(await stagedBytes(ALICE, id)).toBe(data.byteLength);
    const again = await startFinish(ALICE, serverA, id);
    expect(again).not.toBe(stopped);
    expect(await ended(ALICE, again)).toMatchObject({ status: "done", result: { path: "big.bin" } });
    expect(sha(await readFile(path.join(folderA, "big.bin")))).toBe(sha(data));
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("offers no other finish of a hand-over the panel stopped in once its upload is gone, and says why", async () => {
    // One was put in place, its upload removed, and the panel stopped before its job said so; the other was under way.
    const gone = randomUUID();
    const there = randomUUID();
    await send(ALICE, serverA, there, randomBytes(10));
    const [placed, underWay] = await AsyncJobModel.create(
      [gone, there].map((uploadId) => ({
        type: "upload:finish" as const,
        status: "running" as const,
        payload: { actorId: ALICE, serverId: serverA, uploadId, purpose: "file" },
      })),
    );

    await (await import("@/lib/workers/backup-runner")).resetStuckJobs();

    const said = await jobOf(ALICE, String(placed._id));
    expect(said).toMatchObject({ status: "error", result: { canRetry: false, code: "HAND_OVER_UNKNOWN" } });
    expect(said.error).toMatch(/Look in the server's files whether it is there/);
    expect(await jobOf(ALICE, String(underWay._id))).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(await stagedBytes(ALICE, there)).toBe(10);
  });

  it("refuses pieces and DELETE while the upload is being finished", async () => {
    const id = randomUUID();
    const data = randomBytes(1000);
    await send(ALICE, serverA, id, data);
    const hold = await holdHandOver();
    const jobId = await startFinish(ALICE, serverA, id);
    await hold.reached;

    for (const res of [
      await piece(ALICE, serverA, id, 0, data, 1000),
      await piece(ALICE, serverA, id, 1000, new Uint8Array(0), 1000),
      await cancel(ALICE, serverA, id),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "This upload is being finished" });
    }
    expect(await (await state(ALICE, serverA, id)).json()).toEqual({ size: 1000 });

    hold.release();
    expect(await ended(ALICE, jobId)).toMatchObject({ status: "done" });
    expect(sha(await readFile(path.join(folderA, "big.bin")))).toBe(sha(data));
  });

  it("removes the staged upload on DELETE", async () => {
    const id = randomUUID();
    const data = randomBytes(10);
    expect((await piece(ALICE, serverA, id, 0, data.subarray(0, 4), 10)).status).toBe(200);

    expect((await cancel(ALICE, serverA, id)).status).toBe(204);

    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect((await state(ALICE, serverA, id)).status).toBe(404);
    expect((await piece(ALICE, serverA, id, 4, data.subarray(4), 10)).status).toBe(404);
  });

  it("clears on DELETE the user's own upload whose record cannot be read, so it no longer counts", async () => {
    const id = randomUUID();
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, `upload-${ALICE}-${id}.tmp`), randomBytes(4));
    await writeFile(path.join(staging, `upload-${ALICE}-${id}.json`), "{not json");
    expect((await piece(ALICE, serverA, id, 0, randomBytes(4), 10)).status).toBe(400);

    const res = await cancel(ALICE, serverA, id);

    expect(res.status).toBe(404);
    expect(await stagedOf(ALICE, id)).toEqual([]);
    // Its id is cancelled as any other's; the browser starts a new upload under a new one.
    expect((await piece(ALICE, serverA, id, 0, randomBytes(4), 10)).status).toBe(410);
    expect((await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 10)).status).toBe(200);
  });

  it("refuses a first piece that arrives after the DELETE of its upload, and stages nothing again", async () => {
    // A small file goes in one piece. The user cancels while it is on its way, and the DELETE is there first.
    const id = randomUUID();
    let arrive!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        arrive = () => {
          controller.enqueue(randomBytes(10));
          controller.close();
        };
      },
    });
    const late = piece(ALICE, serverA, id, 0, body, 10);
    expect((await cancel(ALICE, serverA, id)).status).toBe(404);
    arrive();

    const res = await late;
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ error: "This upload was cancelled", code: "UPLOAD_CANCELLED" });
    expect(await stagedOf(ALICE, id)).toEqual([]);

    // Cancelled after its first piece: that piece sent again stages nothing either, a later one finds nothing.
    const other = randomUUID();
    expect((await piece(ALICE, serverA, other, 0, randomBytes(4), 10)).status).toBe(200);
    expect((await cancel(ALICE, serverA, other)).status).toBe(204);
    expect((await piece(ALICE, serverA, other, 0, randomBytes(4), 10)).status).toBe(410);
    expect((await piece(ALICE, serverA, other, 4, randomBytes(6), 10)).status).toBe(404);
    expect(await stagedOf(ALICE, other)).toEqual([]);
    // Another user's upload under the same id is theirs, and goes.
    expect((await piece(BOB, serverA, id, 0, randomBytes(4), 10)).status).toBe(200);
  });

  it("still refuses a first piece of a cancelled upload after the panel restarted (#134)", async () => {
    const id = randomUUID();
    expect((await cancel(ALICE, serverA, id)).status).toBe(404);
    // A restart: what the process remembered is gone, the database has it.
    (await import("@/lib/services/upload-tombstones")).forgetCancelsInMemory();

    const res = await piece(ALICE, serverA, id, 0, randomBytes(4), 10);
    expect(res.status).toBe(410);
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("remembers a user's cancels whatever another user cancels: theirs make only their own forgotten", async () => {
    const alices = randomUUID();
    expect((await cancel(ALICE, serverA, alices)).status).toBe(404);

    // Bob cancels more than one user's cancels are remembered (64).
    const bobs = Array.from({ length: 100 }, () => randomUUID());
    for (const id of bobs) expect((await cancel(BOB, serverA, id)).status).toBe(404);

    // Alice's is still remembered.
    expect((await piece(ALICE, serverA, alices, 0, randomBytes(4), 10)).status).toBe(410);
    expect(await stagedOf(ALICE, alices)).toEqual([]);
    // Bob's newest are; his oldest are forgotten.
    expect((await piece(BOB, serverA, bobs[bobs.length - 1], 0, randomBytes(4), 10)).status).toBe(410);
    expect((await piece(BOB, serverA, bobs[0], 0, randomBytes(4), 10)).status).toBe(200);
  });

  it("refuses a piece without a valid offset, size, purpose or id (400), and one larger than an upload may be (413)", async () => {
    const id = randomUUID();
    const bytes = randomBytes(4);
    const refused = async (res: Response, status = 400) => expect(res.status).toBe(status);

    await refused(await piece(ALICE, serverA, id, 0, bytes, 4, { "x-upload-offset": null }));
    for (const size of [null, "", "-1", "1.5", "abc", "99999999999999999"]) {
      await refused(await piece(ALICE, serverA, id, 0, bytes, 4, { "x-upload-size": size }));
    }
    for (const purpose of [null, "", "nonsense", "World"]) {
      await refused(await piece(ALICE, serverA, id, 0, bytes, 4, { "x-upload-purpose": purpose }));
    }
    // On some file systems an id in capitals names the same file as the lowercase one.
    const upper = "ABCDEF00-0000-4000-8000-00000000000A";
    await refused(await piece(ALICE, serverA, upper, 0, bytes, 4));
    await refused(await state(ALICE, serverA, upper));
    await refused(await cancel(ALICE, serverA, upper));
    await refused(await finish(ALICE, serverA, upper));
    expect(await staged()).toEqual({});

    process.env.AETHERA_MAX_UPLOAD_BYTES = "100";
    try {
      await refused(await piece(ALICE, serverA, id, 0, bytes, 101), 413);
      expect(await staged()).toEqual({});
      expect((await piece(ALICE, serverA, id, 0, bytes, 100)).status).toBe(200);
    } finally {
      delete process.env.AETHERA_MAX_UPLOAD_BYTES;
    }
    expect(Object.keys(await staged()).sort()).toEqual([`upload-${ALICE}-${id}.json`, `upload-${ALICE}-${id}.tmp`]);
  });
});

describe("the uploads a user may have open, with finishes", () => {
  it("lets four finishes of uploads idle for long start only three hand-overs; the fourth is told to wait (429)", async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) {
      await send(ALICE, serverA, id, randomBytes(100));
      await makeIdle(ALICE, id);
    }
    const hold = await holdAllHandOvers();

    const answers = await Promise.all(ids.map((id, n) => finish(ALICE, serverA, id, { path: `f${n}.bin` })));

    const statuses = answers.map((res) => res.status).sort();
    expect(statuses).toEqual([202, 202, 202, 429]);
    const refused = answers.find((res) => res.status === 429)!;
    expect(await refused.json()).toMatchObject({ code: "UPLOADS_OPEN" });
    expect(await AsyncJobModel.countDocuments({ type: "upload:finish" })).toBe(3);
    // The refused upload keeps its file for a finish later.
    const left = ids[answers.indexOf(refused)];
    expect(await stagedBytes(ALICE, left)).toBe(100);

    await vi.waitFor(() => expect(hold.held()).toBe(3));
    hold.release();
    const jobs = await AsyncJobModel.find({ type: "upload:finish" }).lean();
    for (const job of jobs) expect(await ended(ALICE, String(job._id))).toMatchObject({ status: "done" });
  });

  it("keeps an upload whose hand-over failed after more than 30 minutes open: it is finished again while three others are open", async () => {
    const { HostError } = await import("@/host/errors");
    const { getLocalHost } = await import("@/lib/hosts");
    const id = randomUUID();
    const data = randomBytes(100);
    await send(ALICE, serverA, id, data);
    // The hand-over runs long, then fails in a way another finish may mend.
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let fail!: () => void;
    const failing = new Promise<void>((resolve) => (fail = resolve));
    vi.spyOn(getLocalHost().files, "uploadStream").mockImplementationOnce(async () => {
      reach();
      await failing;
      throw new HostError("HOST_UNREACHABLE", "The node cannot be reached");
    });
    const first = await startFinish(ALICE, serverA, id);
    await reached;
    // Two other uploads are opened while it runs: it is the third.
    const [one, two, three] = [randomUUID(), randomUUID(), randomUUID()];
    for (const other of [one, two]) expect((await piece(ALICE, serverA, other, 0, randomBytes(4), 10)).status).toBe(200);
    expect((await piece(ALICE, serverA, three, 0, randomBytes(4), 10)).status).toBe(429);
    // Its last piece came more than 30 minutes before it ends.
    await makeIdle(ALICE, id);
    fail();
    expect(await ended(ALICE, first)).toMatchObject({ status: "error", result: { canRetry: true, code: "HOST_UNREACHABLE" } });

    // It is open as it was while it ran: a new upload is still one too many.
    expect((await piece(ALICE, serverA, three, 0, randomBytes(4), 10)).status).toBe(429);
    // And with three others open (the third as a piece would have left it), its finish is let in.
    await writeFile(
      path.join(staging, `upload-${ALICE}-${three}.json`),
      JSON.stringify({ target: { kind: "server", id: serverA }, purpose: "file", size: 10 }),
    );
    await writeFile(path.join(staging, `upload-${ALICE}-${three}.tmp`), randomBytes(4));
    const again = await finish(ALICE, serverA, id);
    expect(again.status).toBe(202);
    const { jobId } = (await again.json()) as { jobId: string };
    expect(await ended(ALICE, jobId)).toMatchObject({ status: "done", result: { path: "big.bin" } });
    expect(sha(await readFile(path.join(folderA, "big.bin")))).toBe(sha(data));
  });

  it("counts a hand-over that started while a piece waited for its turn", async () => {
    const [one, two, idleFinish, idlePiece] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of [one, two]) expect((await piece(ALICE, serverA, id, 0, randomBytes(4), 10)).status).toBe(200);
    await send(ALICE, serverA, idleFinish, randomBytes(10));
    await makeIdle(ALICE, idleFinish);
    expect((await piece(ALICE, serverA, idlePiece, 0, randomBytes(4), 10)).status).toBe(200);
    await makeIdle(ALICE, idlePiece);
    // The finish's job is made slowly: its hand-over is not there yet when the piece arrives.
    const create = AsyncJobModel.create.bind(AsyncJobModel);
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(AsyncJobModel, "create").mockImplementationOnce((async (doc: unknown) => {
      reach();
      await gate;
      return create(doc as never);
    }) as never);
    const hold = await holdHandOver();

    const finishing = finish(ALICE, serverA, idleFinish);
    await reached;
    const resumed = piece(ALICE, serverA, idlePiece, 4, randomBytes(6), 10);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();

    expect((await finishing).status).toBe(202);
    const res = await resumed;
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "UPLOADS_OPEN" });
    expect(await stagedBytes(ALICE, idlePiece)).toBe(4);
    await hold.reached;
    hold.release();
  });
});

describe("mods, plugins and datapacks in pieces", () => {
  const MODS_TEXT = "Mods sind nur für Forge/Fabric-Server verfügbar";
  const PLUGINS_TEXT = "Plugins sind nur für Paper/Spigot/Purpur-Server verfügbar";
  const LIMIT = 128 * MiB;
  const asMod = { "x-upload-purpose": "mod" };

  async function loader(modLoader: string): Promise<void> {
    await ServerModel.updateOne({ _id: serverA }, { $set: { modLoader } });
  }

  /** A body that counts what is read of it. */
  function counted() {
    const seen = { pulled: 0 };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          seen.pulled++;
          controller.enqueue(randomBytes(4));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return { body, seen };
  }

  it("puts a mod sent in pieces on a Fabric server into mods/, and says it as the job's result", async () => {
    await loader("fabric");
    const id = randomUUID();
    const data = randomBytes(7 * MiB);
    for (let offset = 0; offset < data.byteLength; offset += 5 * MiB) {
      const part = data.subarray(offset, offset + 5 * MiB);
      expect((await piece(ALICE, serverA, id, offset, part, data.byteLength, asMod)).status).toBe(200);
    }

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, { filename: "cool.jar" }));

    expect(job).toMatchObject({
      status: "done",
      progress: 100,
      result: { addon: { filename: "cool.jar", size: data.byteLength, enabled: true } },
    });
    expect(sha(await readFile(path.join(folderA, "mods", "cool.jar")))).toBe(sha(data));
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("puts a datapack and a plugin in place, each in its folder", async () => {
    await loader("paper");
    const pack = randomUUID();
    const plug = randomUUID();
    const data = randomBytes(1000);
    expect((await piece(ALICE, serverA, pack, 0, data, 1000, { "x-upload-purpose": "datapack" })).status).toBe(200);
    expect((await piece(ALICE, serverA, plug, 0, data, 1000, { "x-upload-purpose": "plugin" })).status).toBe(200);

    expect(await ended(ALICE, await startFinish(ALICE, serverA, pack, { filename: "p.zip" }))).toMatchObject({ status: "done" });
    expect(await ended(ALICE, await startFinish(ALICE, serverA, plug, { filename: "p.jar" }))).toMatchObject({ status: "done" });

    expect(sha(await readFile(path.join(folderA, "world", "datapacks", "p.zip")))).toBe(sha(data));
    expect(sha(await readFile(path.join(folderA, "plugins", "p.jar")))).toBe(sha(data));
  });

  it("refuses a kind the server's loader does not take (400, today's text), before the body is read", async () => {
    const id = randomUUID();
    for (const [purpose, loaderName, text, code] of [
      ["plugin", "fabric", PLUGINS_TEXT, "PLUGINS_UNSUPPORTED"],
      ["mod", "paper", MODS_TEXT, "MODS_UNSUPPORTED"],
      ["mod", "vanilla", MODS_TEXT, "MODS_UNSUPPORTED"],
    ] as const) {
      await loader(loaderName);
      const { body, seen } = counted();
      const res = await piece(ALICE, serverA, id, 0, body, 4, { "x-upload-purpose": purpose });
      expect(res.status).toBe(400);
      // The code lets the page say it in the user's language.
      expect(await res.json()).toMatchObject({ error: text, code });
      expect(seen.pulled).toBe(0);
    }
    expect(await staged()).toEqual({});
  });

  it("refuses a declared size above 128 MiB (413) at the first piece, before the body is read or anything staged", async () => {
    await loader("fabric");
    for (const purpose of ["mod", "datapack"]) {
      const { body, seen } = counted();
      const res = await piece(ALICE, serverA, randomUUID(), 0, body, LIMIT + 1, { "x-upload-purpose": purpose });
      expect(res.status).toBe(413);
      expect(seen.pulled).toBe(0);
    }
    expect(await staged()).toEqual({});
    // Exactly the limit is taken.
    expect((await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), LIMIT, asMod)).status).toBe(200);
  });

  it("refuses a finish without a file name (400) and keeps the upload", async () => {
    await loader("fabric");
    const id = randomUUID();
    expect((await piece(ALICE, serverA, id, 0, randomBytes(10), 10, asMod)).status).toBe(200);

    for (const body of [{}, { filename: "" }, { filename: 7 }, { filename: "a".repeat(300) }, { path: "x.jar" }, null]) {
      expect((await finish(ALICE, serverA, id, body)).status).toBe(400);
    }

    expect(await AsyncJobModel.countDocuments()).toBe(0);
    expect(await stagedBytes(ALICE, id)).toBe(10);
  });

  it("ends the job with 'Server must be stopped' for a running server and removes the staged file", async () => {
    await loader("fabric");
    const id = randomUUID();
    expect((await piece(ALICE, serverA, id, 0, randomBytes(10), 10, asMod)).status).toBe(200);
    // The server is started after the upload began.
    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "running" } });

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, { filename: "a.jar" }));

    expect(job).toMatchObject({ status: "error", error: "Server must be stopped for this operation", result: { canRetry: false, code: "SERVER_NOT_STOPPED" } });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await readdir(folderA)).toEqual([]);
  });

  it("keeps the staged file for a server that is moving (retryable)", async () => {
    await loader("fabric");
    await ServerModel.updateOne(
      { _id: serverA },
      { $set: { move: { id: new mongoose.Types.ObjectId(), to: new mongoose.Types.ObjectId().toString(), since: new Date() } } },
    );
    const id = randomUUID();
    expect((await piece(ALICE, serverA, id, 0, randomBytes(10), 10, asMod)).status).toBe(200);

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, { filename: "a.jar" }));

    expect(job).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(await stagedBytes(ALICE, id)).toBe(10);
  });

  it("passes the user to the host's call", async () => {
    await loader("fabric");
    const { getLocalHost } = await import("@/lib/hosts");
    const spy = vi.spyOn(getLocalHost().addons, "uploadStream");
    const id = randomUUID();
    expect((await piece(ALICE, serverA, id, 0, randomBytes(10), 10, asMod)).status).toBe(200);

    await ended(ALICE, await startFinish(ALICE, serverA, id, { filename: "a.jar" }));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][4]).toEqual({ userId: ALICE });
  });

  /** Stages a whole add-on of `size` bytes on server A as a mod and returns its id. */
  async function staged1(size = 10): Promise<string> {
    const id = randomUUID();
    expect((await piece(ALICE, serverA, id, 0, randomBytes(size), size, asMod)).status).toBe(200);
    return id;
  }

  /** Holds the next host call for an add-on until `release`; `fail` makes it fail instead. */
  async function holdAddonCall() {
    const { getLocalHost } = await import("@/lib/hosts");
    const addons = getLocalHost().addons;
    const original = addons.uploadStream.bind(addons);
    let release!: () => void;
    let fail!: () => void;
    const gate = new Promise<boolean>((resolve) => {
      release = () => resolve(true);
      fail = () => resolve(false);
    });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const spy = vi.spyOn(addons, "uploadStream").mockImplementationOnce(async (...args) => {
      reach();
      if (!(await gate)) throw new Error("The disk is full");
      return original(...args);
    });
    return { release, fail, reached, spy };
  }

  it("puts the add-ons of two servers in place at once, each as a stream that is never held whole", async () => {
    await loader("fabric");
    await ServerModel.updateOne({ _id: serverB }, { $set: { modLoader: "fabric" } });
    const size = 3 * MiB;
    const dataA = randomBytes(size);
    const dataB = randomBytes(size);
    const one = randomUUID();
    const two = randomUUID();
    expect((await piece(ALICE, serverA, one, 0, dataA, size, asMod)).status).toBe(200);
    expect((await piece(ALICE, serverB, two, 0, dataB, size, asMod)).status).toBe(200);

    const { getLocalHost } = await import("@/lib/hosts");
    const addons = getLocalHost().addons;
    const original = addons.uploadStream.bind(addons);
    const bytes = vi.spyOn(addons, "upload");
    // Each call takes its first piece, then waits until the other call has one too.
    const firstPieces: number[] = [];
    let bothIn!: () => void;
    const both = new Promise<void>((resolve) => (bothIn = resolve));
    const spy = vi.spyOn(addons, "uploadStream").mockImplementation(async (server, kind, filename, data, by) => {
      const reader = data.getReader();
      const first = await reader.read();
      firstPieces.push(first.value?.byteLength ?? 0);
      if (firstPieces.length === 2) bothIn();
      await both;
      const rest = new ReadableStream<Uint8Array>({
        start(controller) {
          if (first.value) controller.enqueue(first.value);
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return original(server, kind, filename, rest, by);
    });

    const first = await startFinish(ALICE, serverA, one, { filename: "one.jar" });
    const second = await startFinish(ALICE, serverB, two, { filename: "two.jar" });

    expect(await ended(ALICE, first)).toMatchObject({ status: "done" });
    expect(await ended(ALICE, second)).toMatchObject({ status: "done" });
    expect(spy).toHaveBeenCalledTimes(2);
    // Neither waited for the other, and neither was read whole before its host had it.
    expect(firstPieces).toHaveLength(2);
    for (const piece of firstPieces) expect(piece).toBeLessThan(size);
    expect(bytes).not.toHaveBeenCalled();
    expect(sha(await readFile(path.join(folderA, "mods", "one.jar")))).toBe(sha(dataA));
    expect(sha(await readFile(path.join(folderB, "mods", "two.jar")))).toBe(sha(dataB));
  });

  it("puts the add-ons of a node's servers in place at once when its runner writes them as they arrive", async () => {
    const { noteRunner, forgetRunner } = await import("@/lib/nodes/runner-support");
    const a = { _id: serverA, host: NODE };
    const b = { _id: serverB, host: NODE };
    try {
      noteRunner(NODE, { version: "1.4.0", protocol: 5 });
      expect(uploads.addonGateKey(a)).not.toBe(uploads.addonGateKey(b));
      expect(uploads.addonGateKey(a)).toBe(uploads.addonGateKey({ _id: serverA, host: NODE }));
      // A runner of before collects an add-on whole: one at a time for the node.
      noteRunner(NODE, { version: "1.3.0", protocol: 2 });
      expect(uploads.addonGateKey(a)).toBe(uploads.addonGateKey(b));
    } finally {
      forgetRunner(NODE);
    }
    // One that has not said what it is is taken for one of before.
    expect(uploads.addonGateKey(a)).toBe(uploads.addonGateKey(b));
  });

  it("puts the add-ons of a node's servers in place one at a time: its runner, one of before, holds each whole", async () => {
    await loader("fabric");
    await ServerModel.updateOne({ _id: serverB }, { $set: { modLoader: "fabric" } });
    await ServerModel.updateMany({ _id: { $in: [serverA, serverB] } }, { $set: { host: NODE } });
    try {
      const one = await staged1();
      const two = randomUUID();
      expect((await piece(ALICE, serverB, two, 0, randomBytes(10), 10, asMod)).status).toBe(200);
      const hold = await holdAddonCall();

      const first = await startFinish(ALICE, serverA, one, { filename: "one.jar" });
      await hold.reached;
      const second = await startFinish(ALICE, serverB, two, { filename: "two.jar" });
      // Another server, on the same node: it waits all the same.
      await vi.waitFor(async () => expect((await jobOf(ALICE, second)).message).toBe("Waiting for another add-on to be put in place"));
      expect(hold.spy).toHaveBeenCalledTimes(1);

      hold.release();
      expect(await ended(ALICE, first)).toMatchObject({ status: "done" });
      expect(await ended(ALICE, second)).toMatchObject({ status: "done" });
      expect(hold.spy).toHaveBeenCalledTimes(2);
    } finally {
      await ServerModel.updateMany({ _id: { $in: [serverA, serverB] } }, { $unset: { host: 1 } });
    }
    expect(uploads.addonGateKey({ _id: serverA, host: NODE })).toBe(uploads.addonGateKey({ _id: serverB, host: NODE }));
    expect(uploads.addonGateKey({ _id: serverA })).not.toBe(uploads.addonGateKey({ _id: serverB }));
  });

  it("puts one add-on of a server in place at a time: the second host call starts after the first ended", async () => {
    await loader("fabric");
    const one = await staged1();
    const two = await staged1();
    const hold = await holdAddonCall();

    const first = await startFinish(ALICE, serverA, one, { filename: "one.jar" });
    await hold.reached;
    const second = await startFinish(ALICE, serverA, two, { filename: "two.jar" });
    // The second job says it waits: it is at the gate.
    await vi.waitFor(async () => expect((await jobOf(ALICE, second)).message).toBe("Waiting for another add-on to be put in place"));

    expect(hold.spy).toHaveBeenCalledTimes(1);
    expect(await jobOf(ALICE, second)).toMatchObject({ status: "running" });
    hold.release();
    expect(await ended(ALICE, first)).toMatchObject({ status: "done" });
    expect(await ended(ALICE, second)).toMatchObject({ status: "done" });
    expect(hold.spy).toHaveBeenCalledTimes(2);
  });

  it("lets the next add-on in when the one before failed, and a running server ends the waiting one in the user's words", async () => {
    await loader("fabric");
    const one = await staged1();
    const two = await staged1();
    const hold = await holdAddonCall();
    const first = await startFinish(ALICE, serverA, one, { filename: "one.jar" });
    await hold.reached;
    const second = await startFinish(ALICE, serverA, two, { filename: "two.jar" });
    await vi.waitFor(async () => expect((await jobOf(ALICE, second)).message).toBe("Waiting for another add-on to be put in place"));
    // The server is started while the second waits for its turn.
    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "running" } });

    hold.fail();

    expect(await ended(ALICE, first)).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(await ended(ALICE, second)).toMatchObject({
      status: "error",
      error: "Server must be stopped for this operation",
      result: { canRetry: false, code: "SERVER_NOT_STOPPED" },
    });
    expect(await stagedOf(ALICE, two)).toEqual([]);
    expect(await stagedBytes(ALICE, one)).toBe(10);
    // The gate is free again.
    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "stopped" } });
    expect(await ended(ALICE, await startFinish(ALICE, serverA, one, { filename: "one.jar" }))).toMatchObject({ status: "done" });
  });

  it("refuses a file name the hosts refuse at the finish (400), starts no job and keeps the upload", async () => {
    await loader("fabric");
    const id = await staged1();

    for (const filename of ["../x.jar", ".hidden.jar", "a/b.jar", "ü".repeat(200) + ".jar"]) {
      const res = await finish(ALICE, serverA, id, { filename });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "ADDON_NAME" });
    }

    expect(await AsyncJobModel.countDocuments()).toBe(0);
    expect(await stagedBytes(ALICE, id)).toBe(10);
  });

  it("ends the job for good when the loader changed between the pieces and the finish", async () => {
    await loader("fabric");
    const id = await staged1();
    await loader("paper");

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, { filename: "a.jar" }));

    expect(job).toMatchObject({ status: "error", error: MODS_TEXT, result: { canRetry: false, code: "MODS_UNSUPPORTED" } });
    expect(await stagedOf(ALICE, id)).toEqual([]);
  });

  it("refuses a first piece for a server that is not stopped, before the body is read, with the old routes' text", async () => {
    await loader("fabric");
    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "running" } });
    const { body, seen } = counted();

    const res = await piece(ALICE, serverA, randomUUID(), 0, body, 4, asMod);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Server must be stopped for this operation", code: "SERVER_NOT_STOPPED" });
    expect(seen.pulled).toBe(0);
    expect(await staged()).toEqual({});
  });

  it("says ADDON_TOO_LARGE with the 413", async () => {
    await loader("fabric");
    const res = await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), LIMIT + 1, asMod);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "ADDON_TOO_LARGE" });
  });

  it("checks the loader again after the wait for the gate", async () => {
    await loader("fabric");
    const one = await staged1();
    const two = await staged1();
    const hold = await holdAddonCall();
    const first = await startFinish(ALICE, serverA, one, { filename: "one.jar" });
    await hold.reached;
    const second = await startFinish(ALICE, serverA, two, { filename: "two.jar" });
    await vi.waitFor(async () => expect((await jobOf(ALICE, second)).message).toBe("Waiting for another add-on to be put in place"));
    await loader("paper");

    hold.release();

    expect(await ended(ALICE, first)).toMatchObject({ status: "done" });
    expect(await ended(ALICE, second)).toMatchObject({ status: "error", error: MODS_TEXT, result: { canRetry: false } });
    expect(await stagedOf(ALICE, two)).toEqual([]);
  });
});

describe("the gate for add-ons, by server", () => {
  type Gate = { running: number; waiting: unknown[] };
  const gates = () => (globalThis as { __aetheraAddonGates?: Map<string, Gate> }).__aetheraAddonGates!;
  const stuck = Symbol("stuck");
  /** What the promise says, or "stuck" when it has not settled after a while. */
  const settled = <T,>(p: Promise<T>) => Promise.race([p, new Promise<symbol>((r) => setTimeout(() => r(stuck), 300))]);

  it("wakes a waiter whose message is still being written when the holder lets go", async () => {
    const holder = await uploads.takeAddonGate("s1", async () => {});
    let finishWrite!: () => void;
    let writing!: () => void;
    const started = new Promise<void>((r) => (writing = r));
    const write = new Promise<void>((r) => (finishWrite = r));
    const waiter = uploads.takeAddonGate("s1", async () => {
      writing();
      await write;
    });
    await started;

    holder(); // during the write
    finishWrite();

    const release = await settled(waiter);
    expect(release).not.toBe(stuck);
    (release as () => void)();
    // A server's gate goes once nothing holds or waits in it.
    expect(gates().has("s1")).toBe(false);
  });

  it("is not wedged by a message that cannot be written", async () => {
    const holder = await uploads.takeAddonGate("s1", async () => {});
    const waiter = uploads.takeAddonGate("s1", async () => {
      throw new Error("The store cannot be reached");
    });

    holder();

    const release = await settled(waiter);
    expect(release).not.toBe(stuck);
    (release as () => void)();
    expect(gates().has("s1")).toBe(false);
  });

  it("holds one server's add-ons back, never another server's", async () => {
    const holder = await uploads.takeAddonGate("s1", async () => {});
    const other = await settled(uploads.takeAddonGate("s2", async () => {}));
    expect(other).not.toBe(stuck);
    const same = uploads.takeAddonGate("s1", async () => {});
    expect(await settled(same)).toBe(stuck);

    holder();
    (other as () => void)();
    const next = await settled(same);
    expect(next).not.toBe(stuck);
    (next as () => void)();
    expect(gates().size).toBe(0);
  });
});

describe("the gate for world conversions", () => {
  type Gate = { running: number; waiting: unknown[] };
  const gate = () => (globalThis as { __aetheraWorldGate?: Gate }).__aetheraWorldGate!;
  const stuck = Symbol("stuck");
  /** What the promise says, or "stuck" when it has not settled after a while. */
  const settled = <T,>(p: Promise<T>) => Promise.race([p, new Promise<symbol>((r) => setTimeout(() => r(stuck), 300))]);

  it("lets one in at a time, and wakes a waiter whose message is still being written when the holder lets go", async () => {
    const holder = await uploads.takeWorldGate(async () => {});
    let finishWrite!: () => void;
    let writing!: () => void;
    const started = new Promise<void>((r) => (writing = r));
    const write = new Promise<void>((r) => (finishWrite = r));
    const waiter = uploads.takeWorldGate(async () => {
      writing();
      await write;
    });
    await started;
    expect(await settled(waiter)).toBe(stuck);

    holder(); // during the write
    finishWrite();

    const release = await settled(waiter);
    expect(release).not.toBe(stuck);
    (release as () => void)();
    expect(gate()).toMatchObject({ running: 0, waiting: [] });
  });

  it("is not wedged by a message that cannot be written", async () => {
    const holder = await uploads.takeWorldGate(async () => {});
    const waiter = uploads.takeWorldGate(async () => {
      throw new Error("The store cannot be reached");
    });

    holder();

    const release = await settled(waiter);
    expect(release).not.toBe(stuck);
    (release as () => void)();
    expect(gate()).toMatchObject({ running: 0, waiting: [] });
  });

  it("is not the add-ons' gate: a world and an add-on go at once", async () => {
    const world = await uploads.takeWorldGate(async () => {});
    const addon = await settled(uploads.takeAddonGate("s1", async () => {}));
    expect(addon).not.toBe(stuck);
    (addon as () => void)();
    world();
  });
});

describe("a world zip in pieces", () => {
  const asWorld = { "x-upload-purpose": "world" };
  const HAS_WORLD = "The server already has a world; a world is only put into a server that has none";
  const NO_WORLD = "The zip holds no Minecraft world (no level.dat)";

  /** A zip of these entries, in memory. */
  async function zipOf(entries: Record<string, Uint8Array | string>): Promise<Buffer> {
    const archive = archiver("zip");
    const parts: Buffer[] = [];
    archive.on("data", (chunk: Buffer) => parts.push(chunk));
    const ended = new Promise<void>((resolve, reject) => {
      archive.on("end", () => resolve());
      archive.on("error", reject);
    });
    for (const [name, content] of Object.entries(entries)) archive.append(Buffer.from(content), { name });
    await archive.finalize();
    await ended;
    return Buffer.concat(parts);
  }

  /** The restore copies on the panel's machine: a converted world is one while it is used. */
  const restoreCopies = () => readdir(restores).catch(() => [] as string[]);

  /** A body that counts what is read of it. */
  function counted() {
    const seen = { pulled: 0 };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          seen.pulled++;
          controller.enqueue(randomBytes(4));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return { body, seen };
  }

  /** A world zip of a single-player save, staged whole for server A; its id and what it holds. */
  async function stagedWorld() {
    const level = randomBytes(2000);
    const region = randomBytes(64 * 1024);
    const id = randomUUID();
    await send(ALICE, serverA, id, await zipOf({ "My World/level.dat": level, "My World/region/r.0.0.mca": region }), asWorld);
    return { id, level, region };
  }

  /** The world in server A's folder is the one of the zip. */
  async function worldIsInPlace(level: Uint8Array, region: Uint8Array): Promise<void> {
    expect(sha(await readFile(path.join(folderA, "world", "level.dat")))).toBe(sha(level));
    expect(sha(await readFile(path.join(folderA, "world", "region", "r.0.0.mca")))).toBe(sha(region));
  }

  const restoreJobs = () => AsyncJobModel.countDocuments({ type: "backup:restore" });

  it("puts a world zip sent in pieces into a stopped server that has none, by a restore job, and makes no backup", async () => {
    const level = randomBytes(2000);
    const region = randomBytes(7 * MiB);
    const zip = await zipOf({ "My World/level.dat": level, "My World/region/r.0.0.mca": region });
    expect(zip.byteLength).toBeGreaterThan(5 * MiB);
    const id = randomUUID();
    await send(ALICE, serverA, id, zip, asWorld);

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({ type: "upload:finish", status: "done", progress: 100 });
    const { restoreJobId } = job.result as { restoreJobId: string };
    expect(Object.keys(job.result!)).toEqual(["restoreJobId"]);
    expect(await ended(ALICE, restoreJobId)).toMatchObject({ type: "backup:restore", status: "done" });
    await worldIsInPlace(level, region);
    // No backup record, and the converted archive does not outlive the restore.
    expect(await BackupModel.countDocuments()).toBe(0);
    await vi.waitFor(async () => expect(await restoreCopies()).toEqual([]));
    // The upload goes once the restore has ended with the world in place.
    await vi.waitFor(async () => expect(await stagedOf(ALICE, id)).toEqual([]));
    expect((await ServerModel.findById(serverA).lean())?.restoringSince).toBeFalsy();
    const restore = await AsyncJobModel.findById(restoreJobId).lean();
    expect(restore!.payload).toMatchObject({ uploadId: id, serverId: serverA, components: ["world"], actorId: ALICE });
    expect(restore!.payload).not.toHaveProperty("backupId");
    // The restore is in the project's log, as the user's, as a world uploaded.
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const logged = await ProjectLogModel.find({ action: "BACKUP_RESTORED", "details.uploadId": id }).lean();
    expect(logged).toHaveLength(1);
    expect(String(logged[0].actor)).toBe(ALICE);
    expect(logged[0]).toMatchObject({
      projectKey: "proj",
      details: { serverId: serverA, components: ["world"], uploadId: id, source: "world uploaded" },
    });
    // The upload is gone: another finish finds none.
    expect((await finish(ALICE, serverA, id, {})).status).toBe(404);
  });

  it("refuses the first piece of a world for a server that has one, before the body is read", async () => {
    for (const [what, make] of [
      ["world/ with a file", () => writeFile(path.join(folderA, "world", "level.dat"), "mine")],
      ["world_nether that is a file", () => writeFile(path.join(folderA, "world_nether"), "mine")],
      ["world_the_end with a folder in it", () => mkdir(path.join(folderA, "world_the_end", "DIM1"), { recursive: true })],
      ["World/ in capitals", () => writeFile(path.join(folderA, "World", "level.dat"), "mine")],
    ] as const) {
      await rm(folderA, { recursive: true, force: true });
      for (const folder of ["world", "World"]) await mkdir(path.join(folderA, folder), { recursive: true });
      await make();
      const { body, seen } = counted();

      const res = await piece(ALICE, serverA, randomUUID(), 0, body, 4, asWorld);

      expect(res.status, what).toBe(400);
      expect(await res.json(), what).toMatchObject({ error: HAS_WORLD });
      expect(seen.pulled, what).toBe(0);
      expect(await staged(), what).toEqual({});
    }
    // Empty world folders are no world.
    await rm(folderA, { recursive: true, force: true });
    for (const folder of ["world", "world_nether", "world_the_end"]) await mkdir(path.join(folderA, folder), { recursive: true });
    expect((await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 4, asWorld)).status).toBe(200);
  });

  it("counts a world folder not read whole as a world", async () => {
    await mkdir(path.join(folderA, "world"), { recursive: true });
    await writeFile(path.join(folderA, "world", "level.dat"), "mine");
    const { fileTreeBudget } = await import("@/host/local/files");
    const before = fileTreeBudget.entries;
    // The tree holds the world folder, and nothing of what is in it.
    fileTreeBudget.entries = 1;
    try {
      const res = await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 4, asWorld);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: HAS_WORLD });
    } finally {
      fileTreeBudget.entries = before;
    }
  });

  it("refuses a world for a server whose folder holds too many entries at its top to tell whether it has a world", async () => {
    const UNKNOWN = "The server's folder holds too many entries to tell whether it has a world";
    for (const folder of ["aaa", "bbb"]) {
      await mkdir(path.join(folderA, folder), { recursive: true });
      await writeFile(path.join(folderA, folder, "f.txt"), "x");
    }
    const { fileTreeBudget } = await import("@/host/local/files");
    const before = fileTreeBudget.entries;
    // The tree holds one of the two top folders, and nothing of what is in it.
    fileTreeBudget.entries = 1;
    try {
      const res = await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 4, asWorld);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: UNKNOWN, code: "WORLD_UNKNOWN" });
    } finally {
      fileTreeBudget.entries = before;
    }

    // A host whose tree is as long as a tree may be: its top may be cut.
    const { FILE_TREE_MAX_ENTRIES } = await import("@/host/limits");
    const { getLocalHost } = await import("@/lib/hosts");
    vi.spyOn(getLocalHost().files, "tree").mockResolvedValue(
      Array.from({ length: FILE_TREE_MAX_ENTRIES }, (_, i) => ({
        name: `f${i}`,
        path: `f${i}`,
        isDirectory: false,
        size: 0,
        modifiedAt: 0,
      })),
    );
    const long = await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 4, asWorld);
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({ error: UNKNOWN, code: "WORLD_UNKNOWN" });
    vi.restoreAllMocks();

    // Read whole, the same folder holds no world.
    expect((await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 4, asWorld)).status).toBe(200);
  });

  it("refuses at the finish a world for a server that got one since, removes the upload and leaves the world as it is", async () => {
    const { id } = await stagedWorld();
    await mkdir(path.join(folderA, "world"), { recursive: true });
    await writeFile(path.join(folderA, "world", "level.dat"), "mine");

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({ status: "error", error: HAS_WORLD, result: { canRetry: false } });
    expect(await readdir(path.join(folderA, "world"))).toEqual(["level.dat"]);
    expect(await readFile(path.join(folderA, "world", "level.dat"), "utf-8")).toBe("mine");
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
  });

  it("refuses a world for a server that is not stopped: at the first piece, and for good at the finish", async () => {
    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "running" } });
    const { body, seen } = counted();
    const first = await piece(ALICE, serverA, randomUUID(), 0, body, 4, asWorld);
    expect(first.status).toBe(400);
    expect(await first.json()).toMatchObject({ error: "Server must be stopped for this operation", code: "SERVER_NOT_STOPPED" });
    expect(seen.pulled).toBe(0);

    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "stopped" } });
    const { id } = await stagedWorld();
    await ServerModel.updateOne({ _id: serverA }, { $set: { status: "running" } });

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({ status: "error", result: { canRetry: false, code: "SERVER_NOT_STOPPED" } });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await readdir(folderA)).toEqual([]);
    expect(await restoreJobs()).toBe(0);
  });

  it("keeps the upload of a world for a server that is moving, and puts it in place on a finish after the move", async () => {
    const { id, level, region } = await stagedWorld();
    await ServerModel.updateOne(
      { _id: serverA },
      { $set: { move: { id: new mongoose.Types.ObjectId(), to: new mongoose.Types.ObjectId().toString(), since: new Date() } } },
    );

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(failed).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
    expect(await restoreCopies()).toEqual([]);

    await ServerModel.updateOne({ _id: serverA }, { $unset: { move: 1 } });
    const done = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
  });

  it("refuses a finish of a world that names a path or a file name (400), and keeps the upload", async () => {
    const { id } = await stagedWorld();

    for (const body of [{ path: "world" }, { filename: "w.zip" }, { path: "" }]) {
      expect((await finish(ALICE, serverA, id, body)).status).toBe(400);
    }

    expect(await AsyncJobModel.countDocuments()).toBe(0);
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
  });

  it("ends the job for good for a zip without a world, and removes the upload", async () => {
    const id = randomUUID();
    await send(ALICE, serverA, id, await zipOf({ "region/r.0.0.mca": "region", "__MACOSX/level.dat": "mac" }), asWorld);

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({ status: "error", error: NO_WORLD, result: { canRetry: false, code: "NO_WORLD" } });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
    expect(await readdir(folderA)).toEqual([]);
  });

  it("ends the job for good for a zip whose entries share their bytes, and removes the upload", async () => {
    const id = randomUUID();
    const zip = overlappingZip({
      blob: randomBytes(64 * 1024),
      copies: 50,
      name: (i) => `world/region/r.${i}.0.mca`,
      files: { "world/level.dat": "level" },
    });
    await send(ALICE, serverA, id, zip, asWorld);

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({
      status: "error",
      error: "The zip's entries overlap; it is refused",
      result: { canRetry: false, code: "ZIP_OVERLAP" },
    });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
    expect(await readdir(folderA)).toEqual([]);
  });

  it("ends the job for good for a world that unpacks to far more than its zip, writes nothing and removes the upload", async () => {
    const id = randomUUID();
    // 80 MiB of zeros: a zip of well under a MiB.
    const zip = await zipOf({ "level.dat": "level", "region/r.0.0.mca": Buffer.alloc(80 * MiB) });
    expect(zip.byteLength).toBeLessThan(MiB);
    await send(ALICE, serverA, id, zip, asWorld);

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({
      status: "error",
      error: "The world unpacks to far more than its zip; it is refused",
      result: { canRetry: false, code: "WORLD_RATIO" },
    });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
    expect(await readdir(folderA)).toEqual([]);
  });

  it("ends the job for good for a zip that unpacks past the upload limit, naming the limit as a size, and removes the upload", async () => {
    const id = randomUUID();
    // 3 MiB of zeros: a zip of a few KiB, well within the upload limit.
    const zip = await zipOf({ "level.dat": "level", "region/r.0.0.mca": Buffer.alloc(3 * MiB) });
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(2 * MiB);
    let job: Job;
    try {
      await send(ALICE, serverA, id, zip, asWorld);
      job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    } finally {
      delete process.env.AETHERA_MAX_UPLOAD_BYTES;
    }

    expect(job).toMatchObject({
      status: "error",
      error: "The zip unpacks to more than 2 MiB",
      result: { canRetry: false, code: "ZIP_TOO_LARGE", limit: 2 * MiB },
    });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
    expect(await readdir(folderA)).toEqual([]);
  });

  it("ends the job for good when the server's disk has no room for the world, and removes the upload and what was converted", async () => {
    const { id } = await stagedWorld();
    // The server's disk is all but full; the backup disk, as the worker sees it, is not.
    diskFull = true;

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    diskFull = false;
    expect(failed).toMatchObject({
      status: "error",
      error: "Not enough free space on the server's disk for this world",
      result: { canRetry: false, code: "NO_ROOM" },
    });
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
    expect(await readdir(folderA)).toEqual([]);
  });

  it("asks room on this machine for the world and its margin only: the converted archive is on the disk already", async () => {
    const { id, level, region } = await stagedWorld();
    const unpacked = level.byteLength + region.byteLength;
    const { getLocalHost } = await import("@/lib/hosts");
    const system = getLocalHost().system;
    const real = system.capacity.bind(system);
    // Room for the world and its margin, not a byte more.
    const capacity = vi.spyOn(system, "capacity").mockImplementation(async () => {
      const seen = await real();
      return { ...seen, disk: { ...seen.disk, data: { total: 1e12, free: unpacked + receiveMargin(unpacked) } } };
    });

    const done = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(capacity).toHaveBeenCalled();
    expect(done).toMatchObject({ status: "done" });
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
  });

  it("asks the server's host how much room its disk has, and keeps the upload when it cannot say", async () => {
    const { id } = await stagedWorld();
    const { getLocalHost } = await import("@/lib/hosts");
    const system = getLocalHost().system;
    const capacity = vi
      .spyOn(system, "capacity")
      .mockResolvedValue({ memory: { total: 1, free: 1 }, cores: 1, disk: { data: null, backup: null } });

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(capacity).toHaveBeenCalled();
    expect(failed).toMatchObject({ status: "error", result: { canRetry: true, code: "ROOM_UNKNOWN" } });
    expect(failed.error).toMatch(/free space on the server's disk could not be told/);
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
  });

  it("ends the job for good, in plain words, for a file that is no zip and for a zip with a name that leads out", async () => {
    const dotted = await zipOf({ "world/level.dat": "level", "qq/x": "evil" });
    for (let at = dotted.indexOf("qq/x"); at !== -1; at = dotted.indexOf("qq/x", at + 1)) dotted.write("../x", at);

    for (const data of [randomBytes(3000), dotted]) {
      const id = randomUUID();
      await send(ALICE, serverA, id, data, asWorld);

      const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

      expect(job).toMatchObject({ status: "error", result: { canRetry: false, code: "ZIP_UNREADABLE" } });
      expect(job.error).toMatch(/^The zip could not be read as a world/);
      expect(job.error).not.toContain(root);
      expect(await stagedOf(ALICE, id)).toEqual([]);
      expect(await restoreCopies()).toEqual([]);
    }
    expect(await restoreJobs()).toBe(0);
    expect(await readdir(folderA)).toEqual([]);
    expect(await readdir(path.join(root, "backups"))).not.toContain("x");
  });

  it("keeps the upload when the backup disk has no room for the converted world, and converts it once there is", async () => {
    const { id, level, region } = await stagedWorld();
    const before = process.env.NODE_OPTIONS;
    // The worker this finish starts sees a backup disk with no room.
    process.env.NODE_OPTIONS = preload(NO_ROOM);
    const failed = await (async () => {
      try {
        return await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
      } finally {
        if (before === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = before;
      }
    })();

    expect(failed).toMatchObject({ status: "error", result: { canRetry: true, code: "NO_DISK_ROOM" } });
    expect(failed.error).toMatch(/^Not enough free space in the backup folder for the converted world/);
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);

    const done = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
  });

  it("keeps the upload when the disk fills up during the conversion, leaves no part of it, and converts it on the next finish", async () => {
    const { id, level, region } = await stagedWorld();
    const before = process.env.NODE_OPTIONS;
    // The worker this finish starts cannot write the converted world.
    process.env.NODE_OPTIONS = preload(FULL_DISK);
    const failed = await (async () => {
      try {
        return await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
      } finally {
        if (before === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = before;
      }
    })();

    expect(failed).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(failed.error).toMatch(/ENOSPC/);
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);

    const done = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
  });

  it("returns the running job for a second finish while the world is converted, and refuses pieces and DELETE", async () => {
    const { id } = await stagedWorld();
    const { getLocalHost } = await import("@/lib/hosts");
    const backups = getLocalHost().backups;
    const original = backups.runJob.bind(backups);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    vi.spyOn(backups, "runJob").mockImplementation(async (job, sink) => {
      if (job.type === "world:convert") {
        reach();
        await gate;
      }
      return original(job, sink);
    });

    const jobId = await startFinish(ALICE, serverA, id, {});
    await reached;

    expect(await startFinish(ALICE, serverA, id, {})).toBe(jobId);
    for (const res of [await piece(ALICE, serverA, id, 0, randomBytes(4), 4, asWorld), await cancel(ALICE, serverA, id)]) {
      expect(res.status).toBe(409);
    }
    expect(await AsyncJobModel.countDocuments({ type: "upload:finish" })).toBe(1);

    release();
    const done = await ended(ALICE, jobId);
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
  });

  it("converts one world at a time: a second waits, says so, and is converted once the first has ended", async () => {
    const first = await stagedWorld();
    const level = randomBytes(1000);
    const region = randomBytes(32 * 1024);
    const second = randomUUID();
    await send(ALICE, serverB, second, await zipOf({ "level.dat": level, "region/r.0.0.mca": region }), asWorld);
    const { getLocalHost } = await import("@/lib/hosts");
    const backups = getLocalHost().backups;
    const original = backups.runJob.bind(backups);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let conversions = 0;
    vi.spyOn(backups, "runJob").mockImplementation(async (job, sink) => {
      if (job.type === "world:convert" && ++conversions === 1) {
        reach();
        await held;
      }
      return original(job, sink);
    });

    const one = await startFinish(ALICE, serverA, first.id, {});
    await reached;
    const two = await startFinish(ALICE, serverB, second, {});

    await vi.waitFor(async () =>
      expect(await jobOf(ALICE, two)).toMatchObject({
        status: "running",
        message: "Waiting for another world to be converted",
      }),
    );
    expect(conversions).toBe(1);

    release();
    for (const jobId of [one, two]) {
      const done = await ended(ALICE, jobId);
      expect(done).toMatchObject({ status: "done" });
      expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    }
    expect(conversions).toBe(2);
    await worldIsInPlace(first.level, first.region);
    expect(sha(await readFile(path.join(folderB, "world", "level.dat")))).toBe(sha(level));
    expect(sha(await readFile(path.join(folderB, "world", "region", "r.0.0.mca")))).toBe(sha(region));
  });

  it("refuses for good a server that got a world while the zip was converted, removes what was converted and leaves the world", async () => {
    const { id } = await stagedWorld();
    const { getLocalHost } = await import("@/lib/hosts");
    const backups = getLocalHost().backups;
    const original = backups.runJob.bind(backups);
    vi.spyOn(backups, "runJob").mockImplementation(async (job, sink) => {
      const result = await original(job, sink);
      // The world is there by the time the conversion ends, the converted copy too.
      if (job.type === "world:convert") {
        expect(await restoreCopies()).toHaveLength(1);
        await mkdir(path.join(folderA, "world"), { recursive: true });
        await writeFile(path.join(folderA, "world", "level.dat"), "mine");
      }
      return result;
    });

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({ status: "error", error: HAS_WORLD, result: { canRetry: false } });
    expect(await readdir(path.join(folderA, "world"))).toEqual(["level.dat"]);
    expect(await readFile(path.join(folderA, "world", "level.dat"), "utf-8")).toBe("mine");
    expect(await restoreCopies()).toEqual([]);
    expect(await stagedOf(ALICE, id)).toEqual([]);
    expect(await restoreJobs()).toBe(0);
  });

  it("keeps the upload and removes the converted world when the restore cannot start: another restore holds the server", async () => {
    const { id, level, region } = await stagedWorld();
    const since = new Date(Date.now() - 1000);
    await ServerModel.updateOne({ _id: serverA }, { $set: { restoringSince: since } });

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(failed).toMatchObject({ status: "error", result: { canRetry: true, code: "RESTORE_IN_PROGRESS" } });
    expect(failed.error).toMatch(/being restored into this server/);
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect(await restoreJobs()).toBe(0);
    // The other restore's claim is not given back by this one.
    expect((await ServerModel.findById(serverA).lean())?.restoringSince).toEqual(since);

    await ServerModel.updateOne({ _id: serverA }, { $unset: { restoringSince: 1 } });
    const done = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
  });

  it("gives the server free and removes the converted world when the restore's job cannot be made", async () => {
    const { id } = await stagedWorld();
    const create = AsyncJobModel.create.bind(AsyncJobModel);
    vi.spyOn(AsyncJobModel, "create").mockImplementation((async (doc: { type?: string }) => {
      if (doc.type === "backup:restore") throw new Error("The store cannot be written");
      return create(doc as never);
    }) as never);

    const failed = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(failed).toMatchObject({ status: "error", result: { canRetry: true } });
    expect(await stagedOf(ALICE, id)).not.toEqual([]);
    expect(await restoreCopies()).toEqual([]);
    expect((await ServerModel.findById(serverA).lean())?.restoringSince).toBeFalsy();
  });

  it("gives the server free and removes the converted world when the restore fails", async () => {
    const { id } = await stagedWorld();
    const { getLocalHost } = await import("@/lib/hosts");
    const backups = getLocalHost().backups;
    const original = backups.runJob.bind(backups);
    vi.spyOn(backups, "runJob").mockImplementation(async (job, sink) => {
      if (job.type === "backup:restore") throw new Error("The disk is full");
      return original(job, sink);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const job = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));

    expect(job).toMatchObject({ status: "done" });
    const restore = await ended(ALICE, (job.result as { restoreJobId: string }).restoreJobId);
    expect(restore).toMatchObject({ status: "error", error: "The disk is full" });
    await vi.waitFor(async () => expect(await restoreCopies()).toEqual([]));
    await vi.waitFor(async () => expect((await ServerModel.findById(serverA).lean())?.restoringSince).toBeFalsy());
    expect(await BackupModel.countDocuments()).toBe(0);
  });

  it("holds the upload while its restore runs and keeps it when the restore fails, so another finish puts the world in place", async () => {
    const { id, level, region } = await stagedWorld();
    const size = await stagedBytes(ALICE, id);
    const { getLocalHost } = await import("@/lib/hosts");
    const backups = getLocalHost().backups;
    const original = backups.runJob.bind(backups);
    let failNow!: () => void;
    const failing = new Promise<void>((resolve) => (failNow = resolve));
    let restores = 0;
    vi.spyOn(backups, "runJob").mockImplementation(async (job, sink) => {
      if (job.type === "backup:restore" && ++restores === 1) {
        await failing;
        throw new Error("The server was started");
      }
      return original(job, sink);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const firstJob = await startFinish(ALICE, serverA, id, {});
    const first = await ended(ALICE, firstJob);
    expect(first).toMatchObject({ status: "done" });
    const firstRestore = (first.result as { restoreJobId: string }).restoreJobId;

    // While the restore runs, the upload is there, and held: a finish is told the same job, a DELETE is refused.
    expect(await stagedBytes(ALICE, id)).toBe(size);
    const again = await finish(ALICE, serverA, id, {});
    expect(await again.json()).toMatchObject({ jobId: firstJob });
    expect((await cancel(ALICE, serverA, id)).status).toBe(409);

    failNow();
    expect(await ended(ALICE, firstRestore)).toMatchObject({ status: "error", error: "The server was started" });
    await vi.waitFor(() => expect(uploads.openHandOvers()).toBe(0));
    // Kept for another try.
    expect(await stagedBytes(ALICE, id)).toBe(size);

    const second = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(second).toMatchObject({ status: "done" });
    expect(await ended(ALICE, (second.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
    await vi.waitFor(async () => expect(await stagedOf(ALICE, id)).toEqual([]));
  });

  /** Fails the first restore once `failNow` is called, after `before` ran; restores after it as they are. */
  async function failFirstRestore(before: () => Promise<void> = async () => {}) {
    const { getLocalHost } = await import("@/lib/hosts");
    const backups = getLocalHost().backups;
    const original = backups.runJob.bind(backups);
    let failNow!: () => void;
    const failing = new Promise<void>((resolve) => (failNow = resolve));
    let restores = 0;
    vi.spyOn(backups, "runJob").mockImplementation(async (job, sink) => {
      if (job.type === "backup:restore" && ++restores === 1) {
        await failing;
        await before();
        throw new Error("The disk failed");
      }
      return original(job, sink);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    return failNow;
  }

  it("keeps the upload of a world whose restore failed after more than 30 minutes open, as it was while it ran", async () => {
    const { id, level, region } = await stagedWorld();
    const failNow = await failFirstRestore();
    const first = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    // Two other uploads are opened while the restore runs: the world is the third.
    for (const other of [randomUUID(), randomUUID()]) {
      expect((await piece(ALICE, serverA, other, 0, randomBytes(4), 10)).status).toBe(200);
    }
    await makeIdle(ALICE, id);
    failNow();
    expect(await ended(ALICE, (first.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "error" });
    await vi.waitFor(() => expect(uploads.openHandOvers()).toBe(0));

    // Still open: a new upload is one too many, and the world's next finish is let in.
    expect((await piece(ALICE, serverA, randomUUID(), 0, randomBytes(4), 10)).status).toBe(429);
    const second = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (second.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
  });

  it("keeps the upload when its restore failed part way and the server has a world since, and puts it in place once the folder is cleared", async () => {
    const { id, level, region } = await stagedWorld();
    const size = await stagedBytes(ALICE, id);
    // The restore writes part of the world before it fails.
    const failNow = await failFirstRestore(async () => {
      await mkdir(path.join(folderA, "world"), { recursive: true });
      await writeFile(path.join(folderA, "world", "level.dat"), "half");
    });
    failNow();
    const first = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (first.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "error" });
    await vi.waitFor(() => expect(uploads.openHandOvers()).toBe(0));

    // What it left is a world: refused for now, and the zip is kept.
    const refused = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(refused).toMatchObject({ status: "error", error: HAS_WORLD, result: { canRetry: true, code: "SERVER_HAS_WORLD" } });
    expect(await stagedBytes(ALICE, id)).toBe(size);
    expect(await restoreCopies()).toEqual([]);
    expect(await readFile(path.join(folderA, "world", "level.dat"), "utf-8")).toBe("half");

    // The user clears the world folder, as the page says, and tries again.
    await rm(path.join(folderA, "world"), { recursive: true, force: true });
    const done = await ended(ALICE, await startFinish(ALICE, serverA, id, {}));
    expect(await ended(ALICE, (done.result as { restoreJobId: string }).restoreJobId)).toMatchObject({ status: "done" });
    await worldIsInPlace(level, region);
    await vi.waitFor(async () => expect(await stagedOf(ALICE, id)).toEqual([]));
  });
});
