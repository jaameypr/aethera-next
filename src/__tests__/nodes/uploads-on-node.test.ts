import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import type { Host } from "@/host/types";
import { pieceAt } from "./harness/seeded-bytes";

// A 500 MB file put on a server in pieces: generated from a seeded stream
// (never whole in memory), sent through the panel's PUT route in 5 MiB pieces
// with one piece dropped on the way, then finished by a job that hands it to
// the server's host. On this machine and on a node (the runner program, the
// panel's real runner routes and a real folder on the runner's side, in one
// process). The file that lands is compared by SHA-256.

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
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-uploads-on-node-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "panel");
  await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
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

/** The local host a runner uses, on a folder of the test's. */
function nodeHost(data: string): Host {
  const dirOf = (projectKey: string, identifier: string) => path.join(data, "servers", `${projectKey}-${identifier}`);
  const local = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => data,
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
  return guardHost({ ...local, ports: { check: async () => ({ status: "free" }) } });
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
  const { token, nodeId } = await nodes.addNode(`node-${++counter}`, OWNER);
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
  for (const r of running.splice(0)) {
    r.stop.abort();
    await r.done?.catch(() => {});
    await rm(r.stateDir, { recursive: true, force: true });
  }
  presence.forgetAll();
  outbox.dropAll();
  await vi.waitFor(() => expect(uploads.openHandOvers()).toBe(0));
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
  { size = SIZE, purpose = "file", dropAt = 40 } = {},
) {
  const id = randomUUID();
  const sum = createHash("sha256");
  let offset = 0;
  let conflicts = 0;
  while (offset < size) {
    const index = offset / PIECE;
    const bytes = pieceAt(index, Math.min(PIECE, size - offset));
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
