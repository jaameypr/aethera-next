import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import { restoreCopyLocation } from "@/host/paths";
import type { BackupProgress, Host, ServerRef } from "@/host/types";

// Backups of a server on a node, with the runner program, the panel's real
// routes (bulk pieces included), the real backup worker and real folders on
// both sides, in one process: what is made on the node stays there; what the
// panel reads of it (a download, a share, a copy for a restore on another
// host) comes as a transfer.

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let sessions: typeof import("@/lib/nodes/sessions");
let limits: typeof import("@/lib/nodes/limits");
let presence: typeof import("@/lib/nodes/presence");
let transfer: typeof import("@/lib/nodes/transfer");
let bulk: typeof import("@/lib/nodes/bulk");
let hosts: typeof import("@/lib/hosts");
let runner: typeof import("@/host/runner/runner");
let enrollment: typeof import("@/host/runner/enroll");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();
const bulkRoutes = {} as Record<"PUT" | "GET", Handler>;
const PANEL = "https://panel.test";
const OWNER = new mongoose.Types.ObjectId().toString();

interface Cut {
  method: "GET" | "PUT";
  index: number;
}
let cuts: Cut[] = [];
let pieces: string[] = [];

const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const bulkPath = /^\/api\/runner\/bulk\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (bulkPath) {
    const method = (init?.method ?? "GET") as "GET" | "PUT";
    const [, id, index] = bulkPath;
    pieces.push(`${method} ${index}`);
    const at = cuts.findIndex((c) => c.method === method && c.index === Number(index));
    if (at >= 0) {
      cuts.splice(at, 1);
      throw new TypeError("fetch failed: other side closed");
    }
    return bulkRoutes[method](new NextRequest(url, init as never), { params: Promise.resolve({ transfer: id, index }) });
  }
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

let root: string;
let panelBackups: string;
let workerBefore: string | undefined;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-backups-on-node-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "panel");
  panelBackups = path.join(root, "panel-backups");
  process.env.AETHERA_BACKUP_DIR = panelBackups;
  await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
  await mkdir(panelBackups, { recursive: true });
  workerBefore = process.env.AETHERA_WORKER_SCRIPT;
  process.env.AETHERA_WORKER_SCRIPT = SCRIPT;
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  outbox = await import("@/lib/nodes/outbox");
  sessions = await import("@/lib/nodes/sessions");
  limits = await import("@/lib/nodes/limits");
  presence = await import("@/lib/nodes/presence");
  transfer = await import("@/lib/nodes/transfer");
  bulk = await import("@/lib/nodes/bulk");
  hosts = await import("@/lib/hosts");
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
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
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
  if (workerBefore === undefined) delete process.env.AETHERA_WORKER_SCRIPT;
  else process.env.AETHERA_WORKER_SCRIPT = workerBefore;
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
  /** The node's backup folder. */
  backups: string;
  stop: AbortController;
  logs: string[];
}

const running: Running[] = [];
let counter = 0;

function nodeHost(data: string): Host {
  const dirOf = (projectKey: string, identifier: string) => path.join(data, "servers", `${projectKey}-${identifier}`);
  const local = createLocalHost({
    docker: {} as never,
    storage: {
      // As on a node: the servers' folders are right in the data directory,
      // where the backup worker looks for them.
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
  return guardHost({ ...local, ports: { check: async () => ({ status: "free" }) } });
}

async function nodeRunning(name = "node-a"): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, OWNER);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-node-"));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  const data = path.join(root, `node-${++counter}`);
  await mkdir(data, { recursive: true });
  const r: Running = { nodeId, stateDir, data, backups: path.join(data, "backups"), stop: new AbortController(), logs: [] };
  running.push(r);
  void runner.runRunner({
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

async function until<T>(check: () => Promise<T | undefined | false | null> | T | undefined | false | null, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out. Runners said:\n${running.flatMap((r) => r.logs).join("\n")}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function serverOn(r: Running, files: Record<string, string | Uint8Array> = {}) {
  const ref: ServerRef = { id: new mongoose.Types.ObjectId().toString(), projectKey: "proj", identifier: `mc${++counter}` };
  const dir = path.join(r.data, "servers", `proj-${ref.identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return { ref, dir, host: hosts.hostFor({ host: r.nodeId }) };
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

function streamOf(data: Uint8Array, chunk = 1024 * 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= data.byteLength) return controller.close();
      controller.enqueue(data.slice(at, at + chunk));
      at += chunk;
    },
  });
}

async function writeTarGz(file: string, entries: Record<string, string>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const pack = tar.pack();
  for (const [name, content] of Object.entries(entries)) pack.entry({ name }, content);
  pack.finalize();
  await pipeline(pack, createGzip(), createWriteStream(file));
}

async function filesIn(dir: string): Promise<string[]> {
  return readdir(dir, { recursive: true }).catch(() => []) as Promise<string[]>;
}

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const MiB = 1024 * 1024;

beforeEach(async () => {
  await NodeModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  transfer.forgetTransfers();
  cuts = [];
  pieces = [];
});

afterEach(async () => {
  for (const r of running.splice(0)) {
    r.stop.abort();
    await new Promise((res) => setTimeout(res, 30));
    await rm(r.stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  presence.forgetAll();
  outbox.dropAll();
});

describe("a node's host, for backups", () => {
  it("makes a backup with the worker on the node, keeps it there and says how far it is", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "world/level.dat": "level", "server.properties": "motd=x" });
    const progress: BackupProgress[] = [];
    const names: string[] = [];

    const result = await host.backups.runJob(
      { type: "backup:create", server: ref, filename: "made.tar.gz", components: ["world", "config"] },
      { onProgress: (p) => progress.push(p) },
    );

    expect(result).toEqual({
      type: "backup:create",
      location: `${ref.id}/made.tar.gz`,
      size: (await stat(path.join(r.backups, ref.id, "made.tar.gz"))).size,
    });
    expect(await filesIn(panelBackups)).toEqual([]);
    await pipeline(
      (await import("node:fs")).createReadStream(path.join(r.backups, ref.id, "made.tar.gz")),
      (await import("node:zlib")).createGunzip(),
      tar.extract().on("entry", (header, stream, next) => {
        names.push(header.name);
        stream.on("end", next);
        stream.resume();
      }),
    );
    expect(names).toEqual(expect.arrayContaining(["world/level.dat", "server.properties"]));
    await until(() => progress.length > 0);
    expect(progress.every((p) => p.percent >= 0 && p.percent <= 100)).toBe(true);
  }, 30_000);

  it("restores, describes, measures and removes an archive on the node", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r, { "world/level.dat": "old" });
    const location = `${ref.id}/kept.tar.gz`;
    await writeTarGz(path.join(r.backups, location), { "world/level.dat": "new", "plugins/a.jar": "jar" });

    await host.backups.runJob({ type: "backup:restore", server: ref, location, components: ["world"] });
    expect(await readFile(path.join(dir, "world", "level.dat"), "utf-8")).toBe("new");

    const described = await host.backups.analyse(location);
    expect(described.components.world).toEqual(["world/level.dat"]);
    expect(described.components.plugins).toEqual(["plugins/a.jar"]);
    expect(await host.backups.size(location)).toBe((await stat(path.join(r.backups, location))).size);
    expect(await host.backups.size(`${ref.id}/none.tar.gz`)).toBeNull();

    await host.backups.remove(location);
    await expect(stat(path.join(r.backups, location))).rejects.toThrow();
  }, 30_000);

  it("makes and restores a backup in the runner's own process", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r, { "world/level.dat": "level" });
    const made = await host.backups.create(ref, { filename: "direct.tar.gz", components: ["world"] });
    expect(made.location).toBe(`${ref.id}/direct.tar.gz`);
    await writeFile(path.join(dir, "world", "level.dat"), "changed");
    await host.backups.restore(ref, made.location, ["world"]);
    expect(await readFile(path.join(dir, "world", "level.dat"), "utf-8")).toBe("level");
  }, 30_000);

  it("gives an archive of the node as it is there, through a connection that breaks", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r);
    const data = randomBytes(20 * MiB + 5);
    await mkdir(path.join(r.backups, ref.id), { recursive: true });
    await writeFile(path.join(r.backups, ref.id, "big.tar.gz"), data);
    cuts = [{ method: "PUT", index: 1 }];

    const opened = await host.backups.open(`${ref.id}/big.tar.gz`, { userId: OWNER });

    expect(opened.size).toBe(data.byteLength);
    expect(sha(await bytesOf(opened.stream))).toBe(sha(data));
    expect(pieces.filter((p) => p === "PUT 1").length).toBe(2);
  }, 60_000);

  it("puts an archive on the node whole, through a connection that breaks", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r);
    const data = randomBytes(20 * MiB + 3);
    cuts = [{ method: "GET", index: 1 }];

    const archive = await host.backups.receive(`${ref.id}/came.tar.gz`, streamOf(data), {
      size: data.byteLength,
      by: { panelWork: true },
    });

    expect(archive).toEqual({ location: `${ref.id}/came.tar.gz`, size: data.byteLength });
    expect(sha(await readFile(path.join(r.backups, ref.id, "came.tar.gz")))).toBe(sha(data));
    const copy = restoreCopyLocation();
    await host.backups.receive(copy, streamOf(Buffer.from("copy")), { by: { panelWork: true } });
    expect(await readFile(path.join(r.backups, copy), "utf-8")).toBe("copy");
  }, 60_000);

  it("keeps imports on the panel's machine", async () => {
    const r = await nodeRunning();
    const { host } = await serverOn(r);
    await expect(host.backups.importArchive("imports/x.tmp", "x.tar.gz")).rejects.toMatchObject({ code: "REFUSED" });
    await expect(host.backups.stageChunk("u", 0, new Uint8Array(1), OWNER)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(host.backups.stagedUpload("u", OWNER)).rejects.toMatchObject({ code: "REFUSED" });
    await expect(host.backups.stageStream(streamOf(Buffer.from("x")))).rejects.toMatchObject({ code: "REFUSED" });
    await expect(
      host.backups.runJob({ type: "backup:import", staged: "imports/x.tmp", filename: "x.tar.gz" }),
    ).rejects.toMatchObject({ code: "REFUSED" });
    await expect(host.backups.read("x/y.tar.gz", 0, 1)).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("fails every call at once while the node is away, and opens no transfer", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r);
    r.stop.abort();
    presence.forgetAll();
    const location = `${ref.id}/a.tar.gz`;
    const calls: Promise<unknown>[] = [
      host.backups.runJob({ type: "backup:create", server: ref, filename: "a.tar.gz", components: ["world"] }),
      host.backups.create(ref, { filename: "a.tar.gz", components: ["world"] }),
      host.backups.restore(ref, location),
      host.backups.remove(location),
      host.backups.analyse(location),
      host.backups.size(location),
      host.backups.open(location, { userId: OWNER }),
      host.backups.receive(location, streamOf(Buffer.from("x")), { by: { panelWork: true } }),
    ];
    for (const call of calls) await expect(call).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect(bulk.transferCount(r.nodeId)).toBe(0);
  });
});
