import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import { HostError } from "@/host/errors";
import { guardHost } from "@/host/guard";
import { receiveMargin } from "@/host/limits";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import type { Host } from "@/host/types";
import { buildT, de, en } from "@/lib/i18n";
import { UploadError, uploadErrorText } from "@/lib/utils/upload-chunked";
import { pieceAt } from "./harness/seeded-bytes";
import { nodeMaker } from "./maker";

// A 500 MB file put on a server in pieces: generated from a seeded stream
// (never whole in memory), sent through the panel's PUT route in 5 MiB pieces
// with one piece dropped on the way, then finished by a job that hands it to
// the server's host. On this machine and on a node (the runner program, the
// panel's real runner routes and a real folder on the runner's side, in one
// process). The file that lands is compared by SHA-256. A world zip goes the
// same way, and a restore job puts its world in the server's folder.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const MiB = 1024 * 1024;
const PIECE = 5 * MiB;
const SIZE = 500 * 1000 * 1000;
/** The most an add-on may be. */
const ADDON_SIZE = 128 * MiB;
const OWNER = new mongoose.Types.ObjectId().toString();
const PANEL = "https://panel.test";

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Route = (req: NextRequest, params: never) => Promise<Response>;

let mongo: MongoMemoryServer;
let root: string;
let panelBackups: string;
let workerBefore: string | undefined;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let presence: typeof import("@/lib/nodes/presence");
let runner: typeof import("@/host/runner/runner");
let enrollment: typeof import("@/host/runner/enroll");
let uploads: typeof import("@/lib/services/server-uploads.service");
let uploadRoute: { PUT: Route };
let finishRoute: { POST: Route };
const handlers = new Map<string, Handler>();
const bulkRoutes = {} as Record<"PUT" | "GET", Handler>;

/** The runner's way to the panel: its routes, called in this process. */
const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const bulk = /^\/api\/runner\/bulk\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (bulk) {
    const method = (init?.method ?? "GET") as "GET" | "PUT";
    return bulkRoutes[method](new NextRequest(url, init as never), { params: Promise.resolve({ transfer: bulk[1], index: bulk[2] }) });
  }
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  if (url.pathname === "/api/runner/answer" && onAnswer) {
    init = { ...init, body: JSON.stringify(onAnswer(JSON.parse(String(init?.body)) as Record<string, unknown>)) };
  }
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-uploads-on-node-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "panel");
  panelBackups = path.join(root, "panel-backups");
  process.env.AETHERA_BACKUP_DIR = panelBackups;
  workerBefore = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");
  await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
  await mkdir(panelBackups, { recursive: true });
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  outbox = await import("@/lib/nodes/outbox");
  presence = await import("@/lib/nodes/presence");
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");
  uploads = await import("@/lib/services/server-uploads.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.create({ name: "Proj", key: "proj", owner: OWNER, members: [] });

  for (const [route, file] of [
    ["/api/runner/enroll", "enroll"],
    ["/api/runner/session/challenge", "session/challenge"],
    ["/api/runner/session", "session"],
    ["/api/runner/channel", "channel"],
    ["/api/runner/orders", "orders"],
    ["/api/runner/heartbeat", "heartbeat"],
    ["/api/runner/answer", "answer"],
    ["/api/runner/events", "events"],
    ["/api/runner/stream", "stream"],
    ["/api/runner/report", "report"],
  ] as const) {
    handlers.set(route, (await import(`@/app/api/runner/${file}/route`)).POST as Handler);
  }
  const pieceRoute = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  bulkRoutes.PUT = pieceRoute.PUT as unknown as Handler;
  bulkRoutes.GET = pieceRoute.GET as unknown as Handler;
  uploadRoute = (await import("@/app/api/servers/[id]/uploads/[uploadId]/route")) as never;
  finishRoute = (await import("@/app/api/servers/[id]/uploads/[uploadId]/finish/route")) as never;
});

afterAll(async () => {
  // What beforeAll made goes, also when it failed half way.
  try {
    await mongoose.disconnect().catch(() => {});
    await mongo?.stop().catch(() => {});
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.AETHERA_DATA_DIR;
    delete process.env.AETHERA_BACKUP_DIR;
    if (workerBefore === undefined) delete process.env.AETHERA_WORKER_SCRIPT;
    else process.env.AETHERA_WORKER_SCRIPT = workerBefore;
  }
});

const TIMING = {
  heartbeatMs: 200,
  renewMs: 2_000,
  firstLineMs: 300,
  readTimeoutMs: 2_000,
  backoffMinMs: 50,
  backoffMaxMs: 200,
  refusedWaitMs: 200,
  pushEveryMs: 40,
  aliveEveryMs: 200,
  reportEveryMs: 200,
  answerBusyMs: 50,
};

interface Running {
  nodeId: string;
  stateDir: string;
  data: string;
  stop: AbortController;
  logs: string[];
  done?: Promise<unknown>;
}
const running: Running[] = [];
let counter = 0;
/** The free space a node says its data disk has, where a test says one; as it is otherwise. */
let nodeFree: number | null = null;
/** The disk a node's backup folder is on, where a test gives it one of its own; that of its data otherwise. */
let nodeBackupDisk: { total: number; free: number } | null = null;
/** What a node refuses a file with, where a test says it. */
let nodeRefuses: (() => Error) | null = null;
/** What the panel's answer route is told of an order, before the panel reads it (a runner of before says less). */
let onAnswer: ((body: Record<string, unknown>) => Record<string, unknown>) | null = null;

/** The local host a runner uses, on a folder of the test's. */
function nodeHost(data: string): Host {
  const dirOf = (projectKey: string, identifier: string) => path.join(data, "servers", `${projectKey}-${identifier}`);
  const local = createLocalHost({
    docker: {} as never,
    storage: {
      // As on a node: the servers' folders are right in the data directory, where the backup worker looks for them.
      getDataDir: () => path.join(data, "servers"),
      getBackupDir: () => path.join(data, "backups"),
      getUploadDir: () => path.join(data, "uploads"),
      getServerDataPath: dirOf,
      resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
      ensureServerDir: async (projectKey, identifier) => {
        await mkdir(dirOf(projectKey, identifier), { recursive: true });
      },
      deleteServerDir: async (projectKey, identifier) => {
        await rm(dirOf(projectKey, identifier), { recursive: true, force: true });
      },
      getServerDirSize: async (projectKey, identifier) => sizeInside(dirOf(projectKey, identifier), { strict: true }),
    },
  });
  const system = {
    ...local.system,
    capacity: async () => {
      const seen = await local.system.capacity();
      if (nodeFree === null) return seen;
      const data = { total: 1e12, free: nodeFree };
      return { ...seen, disk: { data, backup: nodeBackupDisk ?? data } };
    },
  };
  const files: Host["files"] = {
    ...local.files,
    uploadStream: async (server, file, stream, by) => {
      if (!nodeRefuses) return local.files.uploadStream(server, file, stream, by);
      await stream.cancel().catch(() => {});
      throw nodeRefuses();
    },
  };
  return guardHost({ ...local, system, files, ports: { check: async () => ({ status: "free" }) } });
}

async function until<T>(check: () => Promise<T | undefined | false | null> | T | undefined | false | null, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out. Runners said:\n${running.flatMap((r) => r.logs).join("\n")}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function nodeRunning(): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(`node-${++counter}`, await nodeMaker());
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-node-"));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  const data = path.join(root, `node-${++counter}`);
  await mkdir(data, { recursive: true });
  const r: Running = { nodeId, stateDir, data, stop: new AbortController(), logs: [] };
  running.push(r);
  r.done = runner.runRunner({
    stateDir,
    host: nodeHost(data),
    fetch: routedFetch,
    signal: r.stop.signal,
    timing: TIMING,
    transferTiming: { retryMs: [20, 20, 20], busyMs: 20 },
    log: (line) => r.logs.push(line),
    bootId: async () => null,
  });
  await until(() => presence.isOnline(nodeId) && !presence.isFresh(nodeId));
  return r;
}

afterEach(async () => {
  nodeFree = null;
  nodeBackupDisk = null;
  nodeRefuses = null;
  onAnswer = null;
  for (const r of running.splice(0)) {
    r.stop.abort();
    await r.done?.catch(() => {});
    await rm(r.stateDir, { recursive: true, force: true });
  }
  presence.forgetAll();
  outbox.dropAll();
  await vi.waitFor(() => expect(uploads.openHandOvers()).toBe(0), { timeout: 30_000 });
});

async function fileSum(file: string): Promise<string> {
  const sum = createHash("sha256");
  for await (const chunk of createReadStream(file)) sum.update(chunk as Buffer);
  return sum.digest("hex");
}

const url = (server: string, id: string, rest = "") => `http://localhost/api/servers/${server}/uploads/${id}${rest}`;

/** Sends one piece as the browser does; with `lose`, the panel takes it and the sender sees a failed fetch. */
async function sendPiece(
  server: string,
  id: string,
  offset: number,
  body: Uint8Array,
  lose: boolean,
  total = SIZE,
  purpose = "file",
): Promise<Response> {
  currentUser = OWNER;
  const req = new NextRequest(url(server, id), {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "x-upload-offset": String(offset),
      "x-upload-size": String(total),
      "x-upload-purpose": purpose,
    },
    body,
    duplex: "half",
  } as never);
  const res = await uploadRoute.PUT(req, { id: server, uploadId: id } as never);
  if (lose) {
    await res.arrayBuffer();
    throw new TypeError("fetch failed: the answer was lost");
  }
  return res;
}

/** Puts a seeded file on the server in pieces and finishes it; returns its SHA-256 and the 409s seen. */
async function putInPieces(
  server: string,
  finishBody: Record<string, unknown>,
  {
    size = SIZE,
    purpose = "file",
    dropAt = 40,
    pieceOf = async (index: number, length: number) => pieceAt(index, length),
  }: {
    size?: number;
    purpose?: string;
    dropAt?: number;
    /** The bytes of piece `index`, `length` long: the seeded stream unless a file is sent. */
    pieceOf?: (index: number, length: number) => Promise<Uint8Array>;
  } = {},
) {
  const id = randomUUID();
  const sum = createHash("sha256");
  let offset = 0;
  let conflicts = 0;
  while (offset < size) {
    const index = offset / PIECE;
    const bytes = await pieceOf(index, Math.min(PIECE, size - offset));
    let res: Response | null = null;
    try {
      res = await sendPiece(server, id, offset, bytes, index === dropAt && conflicts === 0, size, purpose);
    } catch {
      // The client resends the same piece at the same offset.
      res = await sendPiece(server, id, offset, bytes, false, size, purpose);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code: string; size: number };
      expect(body).toMatchObject({ code: "UPLOAD_OFFSET", size: offset + bytes.byteLength });
      conflicts++;
      sum.update(bytes);
      offset = body.size;
      continue;
    }
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ size: offset + bytes.byteLength });
    sum.update(bytes);
    offset += bytes.byteLength;
  }
  currentUser = OWNER;
  const done = await finishRoute.POST(
    new NextRequest(url(server, id, "/finish"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(finishBody),
    }),
    { id: server, uploadId: id } as never,
  );
  expect(done.status).toBe(202);
  const { jobId } = (await done.json()) as { jobId: string };
  const job = await until(async () => {
    const found = await AsyncJobModel.findById(jobId).lean();
    return found && (found.status === "done" || found.status === "error") ? found : null;
  }, 280_000);
  return { sum: sum.digest("hex"), conflicts, job };
}

describe("a file a node refuses", () => {
  const room = { unit: "bytes" as const, needed: 900 * MiB, free: 400 * MiB, promised: 0 };
  const full = () => new HostError("REFUSED", "Not enough free space for this file", { reason: "NO_DISK_ROOM", room });
  const large = () => new HostError("TOO_LARGE", "An upload holds at most 4 MiB", { limit: 4 * MiB });

  // What is kept for another try goes: the tests after these look for what is left in the staging.
  afterEach(async () => {
    const staging = path.join(root, "panel", ".uploads-in-pieces");
    for (const name of await readdir(staging)) await rm(path.join(staging, name), { recursive: true, force: true });
  });

  async function refusedOnNode(node?: Awaited<ReturnType<typeof nodeRunning>>) {
    const name = `refused${++counter}`;
    const r = node ?? (await nodeRunning());
    await mkdir(path.join(r.data, "servers", `proj-${name}`), { recursive: true });
    const server = await ServerModel.create({
      name: "Refused",
      projectKey: "proj",
      identifier: name,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 29500 + ++counter,
      memory: 1024,
      status: "stopped",
      host: r.nodeId,
    });
    const { job } = await putInPieces(String(server._id), { path: "a.bin" }, { size: 1024, dropAt: -1 });
    return { nodeId: r.nodeId, job };
  }
  const said = (job: { error?: string | null; result?: unknown }, dict: typeof en | typeof de) => {
    const { code, limit } = job.result as { code?: string; limit?: number };
    return uploadErrorText(new UploadError("refused", String(job.error), undefined, code, { limit }), buildT(dict as never), "");
  };

  it("for want of room is kept, said in the user's language as the node's disk, with the figures in the panel's log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      nodeRefuses = full;
      const { nodeId, job } = await refusedOnNode();

      expect(job).toMatchObject({ status: "error", result: { canRetry: true, code: "NODE_NO_DISK_ROOM" } });
      expect(JSON.stringify(job.result)).not.toMatch(/needed|promised/);
      expect(said(job, en)).toBe(en.uploads.nodeNoDiskRoom);
      expect(said(job, de)).toBe(de.uploads.nodeNoDiskRoom);
      const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toContain(nodeId);
      expect(logged).toMatch(/900 MiB needed.*400 MiB free/);
    } finally {
      warn.mockRestore();
    }
  });

  it("as too large names the size in the user's language", async () => {
    nodeRefuses = large;
    const { job } = await refusedOnNode();

    expect(job).toMatchObject({ status: "error", result: { canRetry: false, code: "TOO_LARGE", limit: 4 * MiB } });
    expect(said(job, de)).toBe("Die Datei ist größer als 4 MiB, mehr darf ein Upload nicht sein.");
  });

  it("by a name no host gives is said by its general code and the node's own words, not as the panel's", async () => {
    const node = await nodeRunning();
    nodeRefuses = () => new HostError("REFUSED", "Said by the node", { reason: "IMPORT_LIMIT" });
    expect((await refusedOnNode(node)).job).toMatchObject({ status: "error", error: "Said by the node", result: { code: "REFUSED" } });

    // A text of the node's without a code of the host's.
    nodeRefuses = () => Object.assign(new Error("Said by the node"), { reason: "PORT_IN_USE" }) as never;
    const { job } = await refusedOnNode(node);
    expect(job).toMatchObject({ status: "error", error: expect.stringMatching(/^Node .*: Said by the node$/) });
    expect(JSON.stringify(job.result)).not.toContain("PORT_IN_USE");

    // One a runner gives goes on.
    nodeRefuses = () => new HostError("REFUSED", "Said by the node", { reason: "NODE_BUSY" });
    expect((await refusedOnNode(node)).job).toMatchObject({ status: "error", result: { code: "NODE_BUSY" } });
  });

  it("through a runner that answers only a code and a text is said as before", async () => {
    onAnswer = (body) => {
      const error = body.error as { code: string; message: string } | undefined;
      return error ? { ...body, error: { code: error.code, message: error.message } } : body;
    };
    nodeRefuses = large;
    expect((await refusedOnNode()).job).toMatchObject({ status: "error", result: { canRetry: false, code: "TOO_LARGE" } });
    nodeRefuses = full;
    const { job } = await refusedOnNode();
    expect(job).toMatchObject({ status: "error", error: "Not enough free space for this file", result: { canRetry: true, code: "REFUSED" } });
    expect(said(job, de)).toBe("Not enough free space for this file");
  });
});

describe("a 500 MB file put on a server in pieces", () => {
  it.each(["this machine", "a node"])(
    "puts a 500 MB file in place on %s, the same SHA-256",
    async (where) => {
      const name = `big${++counter}`;
      let folder: string;
      let host: string | undefined;
      if (where === "a node") {
        const r = await nodeRunning();
        host = r.nodeId;
        folder = path.join(r.data, "servers", `proj-${name}`);
      } else {
        folder = path.join(root, "panel", `proj-${name}`);
      }
      await mkdir(folder, { recursive: true });
      const server = await ServerModel.create({
        name: "Big",
        projectKey: "proj",
        identifier: name,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 29500 + ++counter,
        memory: 1024,
        status: "stopped",
        ...(host ? { host } : {}),
      });

      try {
        const { sum, conflicts, job } = await putInPieces(String(server._id), { path: "world/big.bin" });

        expect(conflicts).toBe(1);
        expect(job).toMatchObject({ type: "upload:finish", status: "done", result: { path: "world/big.bin" } });
        const file = path.join(folder, "world", "big.bin");
        expect((await stat(file)).size).toBe(SIZE);
        expect(await fileSum(file)).toBe(sum);
        // Nothing of the upload is left in the staging: no file, no record.
        expect(await readdir(path.join(root, "panel", ".uploads-in-pieces"))).toEqual([]);
      } finally {
        // The 500 MB go however the test ended.
        await rm(folder, { recursive: true, force: true });
      }
    },
    300_000,
  );
});

describe("a 128 MiB mod put on a server in pieces", () => {
  it.each(["this machine", "a node"])(
    "puts the mod in mods/ on %s, the same SHA-256, and leaves the staging empty",
    async (where) => {
      const name = `mod${++counter}`;
      let folder: string;
      let host: string | undefined;
      if (where === "a node") {
        const r = await nodeRunning();
        host = r.nodeId;
        folder = path.join(r.data, "servers", `proj-${name}`);
      } else {
        folder = path.join(root, "panel", `proj-${name}`);
      }
      await mkdir(folder, { recursive: true });
      const server = await ServerModel.create({
        name: "Modded",
        projectKey: "proj",
        identifier: name,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 29500 + ++counter,
        memory: 1024,
        status: "stopped",
        modLoader: "fabric",
        ...(host ? { host } : {}),
      });

      try {
        const { sum, job } = await putInPieces(
          String(server._id),
          { filename: "big.jar" },
          { size: ADDON_SIZE, purpose: "mod", dropAt: 10 },
        );

        expect(job).toMatchObject({ type: "upload:finish", status: "done", result: { addon: { filename: "big.jar", size: ADDON_SIZE } } });
        const file = path.join(folder, "mods", "big.jar");
        expect((await stat(file)).size).toBe(ADDON_SIZE);
        expect(await fileSum(file)).toBe(sum);
        expect(await readdir(path.join(root, "panel", ".uploads-in-pieces"))).toEqual([]);
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
    120_000,
  );
});

const REGION_SIZE = 40 * MiB;

/**
 * Writes a world zip of a single-player save to `file`: a small level.dat and
 * a 40 MiB region file of seeded bytes that do not compress. Streamed, never
 * whole in memory. Says the SHA-256 of both.
 */
async function writeWorldZip(file: string): Promise<{ level: Buffer; levelSum: string; regionSum: string }> {
  const level = Buffer.from(randomUUID().repeat(60));
  const regionSum = createHash("sha256");
  async function* region() {
    for (let i = 0; i < REGION_SIZE / PIECE; i++) {
      const bytes = pieceAt(1000 + i, PIECE);
      regionSum.update(bytes);
      yield Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
  }
  const archive = archiver("zip", { store: true });
  const written = pipeline(archive, createWriteStream(file));
  archive.append(level, { name: "My World/level.dat" });
  archive.append(Readable.from(region()), { name: "My World/region/r.0.0.mca" });
  await archive.finalize();
  await written;
  return { level, levelSum: createHash("sha256").update(level).digest("hex"), regionSum: regionSum.digest("hex") };
}

describe("a world zip put on a server in pieces", () => {
  it.each(["this machine", "a node"])(
    "becomes the world of a stopped server on %s by a restore job, the same SHA-256, and leaves no copy behind",
    async (where) => {
      const name = `world${++counter}`;
      let folder: string;
      let host: string | undefined;
      let restoreCopies = path.join(panelBackups, "restores");
      if (where === "a node") {
        const r = await nodeRunning();
        host = r.nodeId;
        folder = path.join(r.data, "servers", `proj-${name}`);
      } else {
        folder = path.join(root, "panel", `proj-${name}`);
      }
      await mkdir(folder, { recursive: true });
      const server = await ServerModel.create({
        name: "World",
        projectKey: "proj",
        identifier: name,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 29500 + ++counter,
        memory: 1024,
        status: "stopped",
        ...(host ? { host } : {}),
      });
      const zipFile = path.join(root, `${name}.zip`);

      try {
        const { levelSum, regionSum } = await writeWorldZip(zipFile);
        const zipSize = (await stat(zipFile)).size;
        const handle = await open(zipFile, "r");
        let sent;
        try {
          sent = await putInPieces(String(server._id), {}, {
            size: zipSize,
            purpose: "world",
            dropAt: 3,
            pieceOf: async (index, length) => {
              const buffer = Buffer.alloc(length);
              await handle.read(buffer, 0, length, index * PIECE);
              return buffer;
            },
          });
        } finally {
          await handle.close();
        }

        expect(sent.conflicts).toBe(1);
        expect(sent.job).toMatchObject({ type: "upload:finish", status: "done", result: { restoreJobId: expect.any(String) } });
        const { restoreJobId } = sent.job.result as { restoreJobId: string };
        const restore = await until(async () => {
          const found = await AsyncJobModel.findById(restoreJobId).lean();
          return found && (found.status === "done" || found.status === "error") ? found : null;
        }, 120_000);
        expect(restore).toMatchObject({ type: "backup:restore", status: "done" });

        expect(await fileSum(path.join(folder, "world", "level.dat"))).toBe(levelSum);
        expect(await fileSum(path.join(folder, "world", "region", "r.0.0.mca"))).toBe(regionSum);
        // The staging and the restore copies, on the panel and on the node, are
        // empty again: both go once the panel has seen the restore end.
        if (where === "a node") restoreCopies = path.join(running[running.length - 1].data, "backups", "restores");
        await vi.waitFor(
          async () => {
            expect(await readdir(path.join(root, "panel", ".uploads-in-pieces"))).toEqual([]);
            expect(await readdir(path.join(panelBackups, "restores")).catch(() => [])).toEqual([]);
            expect(await readdir(restoreCopies).catch(() => [])).toEqual([]);
          },
          { timeout: 30_000 },
        );
      } finally {
        await rm(folder, { recursive: true, force: true });
        await rm(zipFile, { force: true });
      }
    },
    180_000,
  );

  it(
    "is refused for good on a node with room for the world but not for the archive's copy beside it, leaves nothing behind, and goes in once there is room for both",
    async () => {
      const name = `world${++counter}`;
      const r = await nodeRunning();
      const folder = path.join(r.data, "servers", `proj-${name}`);
      const nodeCopies = path.join(r.data, "backups", "restores");
      await mkdir(folder, { recursive: true });
      const server = await ServerModel.create({
        name: "World",
        projectKey: "proj",
        identifier: name,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 29500 + ++counter,
        memory: 1024,
        status: "stopped",
        host: r.nodeId,
      });
      const zipFile = path.join(root, `${name}.zip`);
      const sendWorld = async () => {
        const zipSize = (await stat(zipFile)).size;
        const handle = await open(zipFile, "r");
        try {
          return await putInPieces(String(server._id), {}, {
            size: zipSize,
            purpose: "world",
            dropAt: 3,
            pieceOf: async (index, length) => {
              const buffer = Buffer.alloc(length);
              await handle.read(buffer, 0, length, index * PIECE);
              return buffer;
            },
          });
        } finally {
          await handle.close();
        }
      };
      const restoreJobs = () => AsyncJobModel.countDocuments({ type: "backup:restore", "payload.serverId": String(server._id) });

      try {
        const { level, levelSum, regionSum } = await writeWorldZip(zipFile);
        const unpacked = level.byteLength + REGION_SIZE;
        // The archive does not compress: about the world's size, 40 MiB, beside it until the unpack ends.
        nodeFree = unpacked + receiveMargin(unpacked) + REGION_SIZE / 2;

        const refused = await sendWorld();

        expect(refused.job).toMatchObject({
          type: "upload:finish",
          status: "error",
          error: "Not enough free space on the server's disk for this world",
          result: { canRetry: false, code: "NO_ROOM" },
        });
        expect(await restoreJobs()).toBe(0);
        expect(await readdir(path.join(root, "panel", ".uploads-in-pieces"))).toEqual([]);
        expect(await readdir(path.join(panelBackups, "restores")).catch(() => [])).toEqual([]);
        expect(await readdir(nodeCopies).catch(() => [])).toEqual([]);
        expect(await readdir(folder)).toEqual([]);

        const both = unpacked + 2 * REGION_SIZE;
        nodeFree = both + receiveMargin(both);
        const sent = await sendWorld();

        expect(sent.job).toMatchObject({ type: "upload:finish", status: "done", result: { restoreJobId: expect.any(String) } });
        const { restoreJobId } = sent.job.result as { restoreJobId: string };
        const restore = await until(async () => {
          const found = await AsyncJobModel.findById(restoreJobId).lean();
          return found && (found.status === "done" || found.status === "error") ? found : null;
        }, 120_000);
        expect(restore).toMatchObject({ type: "backup:restore", status: "done" });
        expect(await fileSum(path.join(folder, "world", "level.dat"))).toBe(levelSum);
        expect(await fileSum(path.join(folder, "world", "region", "r.0.0.mca"))).toBe(regionSum);
      } finally {
        await rm(folder, { recursive: true, force: true });
        await rm(zipFile, { force: true });
      }
    },
    240_000,
  );

  it(
    "goes to a node whose backups are on a disk of their own when each disk has room for its part, and is refused when the backups' has none for the archive",
    async () => {
      const name = `world${++counter}`;
      const r = await nodeRunning();
      const folder = path.join(r.data, "servers", `proj-${name}`);
      await mkdir(folder, { recursive: true });
      const server = await ServerModel.create({
        name: "World",
        projectKey: "proj",
        identifier: name,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 29500 + ++counter,
        memory: 1024,
        status: "stopped",
        host: r.nodeId,
      });
      const zipFile = path.join(root, `${name}.zip`);
      try {
        const { level, levelSum } = await writeWorldZip(zipFile);
        const zip = await readFile(zipFile);
        const sendWorld = () =>
          putInPieces(String(server._id), {}, {
            size: zip.byteLength,
            purpose: "world",
            dropAt: -1,
            pieceOf: async (index, length) => zip.subarray(index * PIECE, index * PIECE + length),
          });
        const unpacked = level.byteLength + REGION_SIZE;

        // Plenty for the world, but the archive does not fit where the node keeps it.
        nodeFree = 1e11;
        nodeBackupDisk = { total: 5e11, free: receiveMargin(1) };
        expect((await sendWorld()).job).toMatchObject({ status: "error", result: { canRetry: false, code: "NO_ROOM" } });
        expect(await readdir(folder)).toEqual([]);

        // The data disk has room for the world and not a byte for the archive, which is on the other.
        nodeFree = unpacked + receiveMargin(unpacked);
        nodeBackupDisk = { total: 5e11, free: 1e11 };
        const sent = await sendWorld();

        expect(sent.job).toMatchObject({ type: "upload:finish", status: "done", result: { restoreJobId: expect.any(String) } });
        const { restoreJobId } = sent.job.result as { restoreJobId: string };
        const restore = await until(async () => {
          const found = await AsyncJobModel.findById(restoreJobId).lean();
          return found && (found.status === "done" || found.status === "error") ? found : null;
        }, 120_000);
        expect(restore).toMatchObject({ type: "backup:restore", status: "done" });
        expect(await fileSum(path.join(folder, "world", "level.dat"))).toBe(levelSum);
      } finally {
        await rm(folder, { recursive: true, force: true });
        await rm(zipFile, { force: true });
      }
    },
    240_000,
  );
});
