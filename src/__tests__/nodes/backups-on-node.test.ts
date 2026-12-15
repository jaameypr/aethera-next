import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import { HostError } from "@/host/errors";
import { restoreCopyLocation } from "@/host/paths";
import { RESTORE_NO_ROOM_TEXT } from "@/host/rules/restore-room";
import type { BackupProgress, Host, ServerRef } from "@/host/types";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";

// Backups of a server on a node, with the runner program, the panel's real
// routes (bulk pieces included), the real backup worker and real folders on
// both sides, in one process: what is made on the node stays there; what the
// panel reads of it (a download, a share, a copy for a restore on another
// host) comes as a transfer.

const SCRIPT = path.resolve(__dirname, "../../../scripts/backup-worker.js");

// The user a page's request comes from; everything after the session is real.
const session = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: unknown, ctx: { session: { userId: string }; params: unknown }) => Promise<Response>) =>
    async (req: unknown, ctx: { params: Promise<unknown> | unknown }) =>
      handler(req, { session: { userId: session.userId }, params: await ctx.params }),
}));

// The console of a running server: whether save-on gets through is said by the test.
const saves = vi.hoisted(() => ({
  through: true,
  on: [] as string[],
}));
vi.mock("@/lib/services/minecraft-saves", () => ({
  issueMinecraftSaveOff: async () => {},
  issueMinecraftSaveOn: async (serverId: string) => {
    saves.on.push(serverId);
    return saves.through;
  },
}));

let mongo: MongoMemoryServer;
let settle: typeof import("@/lib/services/backup-settle");
let restores: typeof import("@/lib/services/server-restore");
let jobsRunner: typeof import("@/lib/workers/backup-runner");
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
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let InstalledModuleModel: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
let strategy: typeof import("@/lib/services/backup-strategy.service");
let backupService: typeof import("@/lib/services/backup.service");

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
/** Called as a piece request comes, before it is answered. */
let onPiece: ((method: "GET" | "PUT", index: number) => Promise<void> | void) | null = null;

/** As a real fetch: given up when its signal is aborted, whatever the other side still does. */
function abortable(answer: Promise<Response>, signal: AbortSignal | null | undefined): Promise<Response> {
  if (!signal) return answer;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new DOMException("This operation was aborted", "AbortError"));
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

const routedFetch: typeof fetch = (input, init) => abortable(route(input, init), init?.signal);

/** While true, no request of a runner reaches the panel: its node is away. */
let down = false;

const route: typeof fetch = async (input, init) => {
  if (down) throw new TypeError("fetch failed: the panel cannot be reached");
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const bulkPath = /^\/api\/runner\/bulk\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (bulkPath) {
    const method = (init?.method ?? "GET") as "GET" | "PUT";
    const [, id, index] = bulkPath;
    pieces.push(`${method} ${index}`);
    await onPiece?.(method, Number(index));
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
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  InstalledModuleModel = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
  strategy = await import("@/lib/services/backup-strategy.service");
  backupService = await import("@/lib/services/backup.service");
  restores = await import("@/lib/services/server-restore");
  jobsRunner = await import("@/lib/workers/backup-runner");
  settle = await import("@/lib/services/backup-settle");
  settle.watchNodeBackups();
  settle.settleTiming.retryMs = 100;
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
  /** Ends when the runner's loop has ended. */
  done?: Promise<unknown>;
}

/**
 * The node goes away: its runner stops, and what it still had on the way
 * has arrived before the panel forgets it, so nothing makes it online again.
 */
async function away(r: Running) {
  r.stop.abort();
  await Promise.race([r.done?.catch(() => {}), new Promise((res) => setTimeout(res, 5_000))]);
  // A request the runner made before it stopped may still be in the panel's
  // hands and mark the node seen: forgotten until it stays so.
  const end = Date.now() + 10_000;
  for (let quiet = 0; quiet < 3; ) {
    if (Date.now() > end) throw new Error("The node kept being seen after its runner stopped");
    presence.forget(r.nodeId);
    await new Promise((res) => setTimeout(res, 100));
    quiet = presence.isOnline(r.nodeId) ? 0 : quiet + 1;
  }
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

async function nodeRunning(name = "node-a", tamper: (host: Host) => Host = (h) => h): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, OWNER);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-node-"));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  const data = path.join(root, `node-${++counter}`);
  await mkdir(data, { recursive: true });
  const r: Running = { nodeId, stateDir, data, backups: path.join(data, "backups"), stop: new AbortController(), logs: [] };
  running.push(r);
  r.done = runner.runRunner({
    stateDir,
    host: tamper(nodeHost(data)),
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
  onPiece = null;
});

afterEach(async () => {
  for (const r of running.splice(0)) {
    r.stop.abort();
    // Once it returned, nothing of it writes there any more.
    await r.done?.catch(() => {});
    await rm(r.stateDir, { recursive: true, force: true });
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
      sha256: sha(await readFile(path.join(r.backups, ref.id, "made.tar.gz"))),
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
    await expect(
      host.backups.stageStream(streamOf(Buffer.from("x")), {
        owner: "65f00000000000000000a0a0",
        id: "0f8fad5b-d9cb-469f-a165-70867728950e",
        size: 1,
      }),
    ).rejects.toMatchObject({ code: "REFUSED" });
    await expect(host.backups.removeStaged("imports/download-1-abc")).rejects.toMatchObject({ code: "REFUSED" });
    expect(await host.backups.stagedDownloads("65f00000000000000000a0a0")).toEqual([]);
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

// ---------------------------------------------------------------------------
// The panel's backups of node servers: the services the routes call
// ---------------------------------------------------------------------------

const ZERO = "000000000000000000000000";

/** A server record on a node (or on the panel's machine, `r` null), with these files in its folder. */
async function serverRecord(r: Running | null, files: Record<string, string> = {}) {
  const identifier = `mc${++counter}`;
  const dir = r
    ? path.join(r.data, "servers", `proj-${identifier}`)
    : path.join(process.env.AETHERA_DATA_DIR!, `proj-${identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  const server = await ServerModel.create({
    name: `Server ${counter}`,
    projectKey: "proj",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 29000 + counter,
    memory: 1024,
    status: "stopped",
    ...(r ? { host: r.nodeId } : {}),
  });
  return { server, id: server._id.toString(), dir };
}

async function jobEnded(jobId: string) {
  return until(async () => {
    const job = await AsyncJobModel.findById(jobId).lean();
    return job && (job.status === "done" || job.status === "error") ? job : null;
  }, 30_000);
}

async function backupEnded(backupId: string) {
  return until(async () => {
    const backup = await BackupModel.findById(backupId).lean();
    return backup && (backup.status === "completed" || backup.status === "failed") ? backup : null;
  }, 30_000);
}

/** A backup of a server on its host, made the way the page makes one. */
async function madeBackup(serverId: string) {
  const started = await strategy.createBackupWithStrategy(serverId, ["world", "config"], OWNER);
  return backupEnded(started._id.toString());
}

async function restored(backupId: string, serverId: string) {
  const job = await strategy.restoreBackupViaWorker(backupId, serverId, ["world"], OWNER);
  return jobEnded(job._id.toString());
}

describe("a backup of a node server, as the panel makes it", () => {
  afterEach(async () => {
    await BackupModel.deleteMany({});
    await ServerModel.deleteMany({});
    await AsyncJobModel.deleteMany({});
    await InstalledModuleModel.deleteMany({});
  });

  it("is made by the runner and kept on the node, with the node in its record", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level" });

    const backup = await madeBackup(id);

    expect(backup.status).toBe("completed");
    expect(backup.host).toBe(r.nodeId);
    expect(backup.path).toBe(`${id}/${backup.filename}`);
    const onNode = await stat(path.join(r.backups, id, backup.filename));
    expect(backup.size).toBe(onNode.size);
    expect(await filesIn(panelBackups)).toEqual([]);
  }, 60_000);

  it("does not go through the async-backups module, which is installed", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    await InstalledModuleModel.create({
      moduleId: "async-backups",
      name: "Async backups",
      version: "1.0.0",
      type: "docker",
      status: "running",
      internalUrl: "http://async-backups.test",
      config: [],
      installedBy: OWNER,
    } as never);
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(String(input));
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      expect((await strategy.getBackupCapabilities()).async).toBe(true);
      const backup = await madeBackup(id);
      expect(backup.status).toBe("completed");
      expect(backup.strategy).toBe("sync");
      expect(asked.filter((url) => url.startsWith("http://async-backups.test"))).toEqual([]);
      await stat(path.join(r.backups, id, backup.filename));
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 60_000);

  it("is refused at once while the node is away, and no record is made", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    await away(r);

    await expect(strategy.createBackupWithStrategy(id, ["world"], OWNER)).rejects.toMatchObject({
      code: "HOST_UNREACHABLE",
    });
    expect(await BackupModel.countDocuments({ serverId: id })).toBe(0);
  });

  it("fails when the runner reports another archive than it was asked for", async () => {
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      backups: {
        ...host.backups,
        runJob: async (job, sink) => {
          const result = await host.backups.runJob(job, sink);
          return result.type === "backup:create" ? { ...result, location: `${ZERO}/someone-else.tar.gz` } : result;
        },
      },
    }));
    const { id } = await serverRecord(r, { "world/level.dat": "level" });

    const backup = await madeBackup(id);

    expect(backup.status).toBe("failed");
    expect(backup.path).toBe(`${id}/${backup.filename}`);
    expect(backup.errorMessage).toMatch(/another archive/);
    // What it made under the name it was given is removed again.
    expect(await filesIn(path.join(r.backups, id))).toEqual([]);
  }, 60_000);

  it("keeps every backup record when a restore is answered as a backup made, with a file name of \"undefined\"", async () => {
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      backups: {
        ...host.backups,
        runJob: async (job, sink) => {
          const result = await host.backups.runJob(job, sink);
          if (job.type !== "backup:restore") return result;
          return { type: "backup:create", location: `${job.server.id}/undefined`, size: 2 ** 53 - 1 } as never;
        },
      },
    }));
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const local = await serverRecord(null, { "world/level.dat": "here" });
    const victim = await madeBackup(local.id);
    const before = await BackupModel.findById(victim._id).lean();

    const job = await restored(victim._id.toString(), id);

    expect(job.status).toBe("error");
    expect(job.error).toMatch(/another job/);
    const after = await BackupModel.findById(victim._id).lean();
    expect({ path: after!.path, size: after!.size, status: after!.status, host: after!.host }).toEqual({
      path: before!.path,
      size: before!.size,
      status: before!.status,
      host: before!.host,
    });
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("fails a backup answered as a restore, and frees the server for the next one", async () => {
    let lie = true;
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      backups: {
        ...host.backups,
        runJob: async (job, sink) => {
          const result = await host.backups.runJob(job, sink);
          return lie && job.type === "backup:create" ? ({ type: "backup:restore" } as never) : result;
        },
      },
    }));
    const { id } = await serverRecord(r, { "world/level.dat": "level" });

    const backup = await madeBackup(id);

    expect(backup.status).toBe("failed");
    expect(backup.errorMessage).toMatch(/another job/);
    lie = false;
    expect((await madeBackup(id)).status).toBe("completed");
  }, 60_000);

  it("is described and deleted on the node", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level", "server.properties": "x" });
    const backup = await madeBackup(id);

    const described = await backupService.describeBackupComponents(backup._id.toString());
    expect(described.components.world).toEqual(["world/level.dat"]);

    expect(await backupService.deleteBackup(backup._id.toString())).toEqual({ fileLeftInPlace: false });
    expect(await BackupModel.findById(backup._id)).toBeNull();
    await expect(stat(path.join(r.backups, id, backup.filename))).rejects.toThrow();
  }, 60_000);

  it("stays listed while its node is away, and is not deleted then", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const backup = await madeBackup(id);
    await away(r);

    expect((await backupService.listBackups(id)).map((b) => b._id.toString())).toEqual([backup._id.toString()]);
    await expect(backupService.deleteBackup(backup._id.toString())).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    await expect(backupService.describeBackupComponents(backup._id.toString())).rejects.toMatchObject({
      code: "HOST_UNREACHABLE",
    });
    expect(await BackupModel.findById(backup._id)).not.toBeNull();
    await stat(path.join(r.backups, id, backup.filename));
  }, 60_000);

  it("loses its record, not its file, when its node was revoked", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const backup = await madeBackup(id);
    await nodes.revokeNode(r.nodeId, OWNER);

    expect(await backupService.deleteBackup(backup._id.toString())).toEqual({ fileLeftInPlace: true, where: "removed-node" });
    expect(await BackupModel.findById(backup._id)).toBeNull();
    await stat(path.join(r.backups, id, backup.filename));
  }, 60_000);
});

describe("a restore with a node", () => {
  afterEach(async () => {
    await BackupModel.deleteMany({});
    await ServerModel.deleteMany({});
    await AsyncJobModel.deleteMany({});
  });

  it("restores a node's backup into its server on the node", async () => {
    const r = await nodeRunning();
    const { id, dir } = await serverRecord(r, { "world/level.dat": "made" });
    const backup = await madeBackup(id);
    await writeFile(path.join(dir, "world", "level.dat"), "changed");

    const job = await restored(backup._id.toString(), id);

    expect(job.status).toBe("done");
    expect(await readFile(path.join(dir, "world", "level.dat"), "utf-8")).toBe("made");
    expect(pieces).toEqual([]);
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("restores a node's backup into a server on the panel's machine", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "from the node" });
    const local = await serverRecord(null, { "world/level.dat": "local" });
    const backup = await madeBackup(onNode.id);

    const job = await restored(backup._id.toString(), local.id);

    expect(job.status).toBe("done");
    expect(await readFile(path.join(local.dir, "world", "level.dat"), "utf-8")).toBe("from the node");
    // The copy it was restored from is gone again.
    expect(await filesIn(path.join(panelBackups, "restores"))).toEqual([]);
  }, 60_000);

  it("copies one backup at a time for a user, across nodes and servers: a second is refused until the first is copied", async () => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    let asked = 0;
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      backups: {
        ...host.backups,
        open: async (...args: Parameters<Host["backups"]["open"]>) => {
          asked++;
          await opened;
          return host.backups.open(...args);
        },
      },
    }));
    const onNode = await serverRecord(r, { "world/level.dat": "from the node" });
    const first = await serverRecord(null, { "world/level.dat": "a" });
    const second = await serverRecord(null, { "world/level.dat": "b" });
    const third = await serverRecord(null, { "world/level.dat": "c" });
    const backup = (await madeBackup(onNode.id))._id.toString();

    const copying = await strategy.restoreBackupViaWorker(backup, first.id, ["world"], OWNER);
    await until(() => asked === 1);

    await expect(strategy.restoreBackupViaWorker(backup, second.id, ["world"], OWNER)).rejects.toMatchObject({
      statusCode: 429,
      message: expect.stringMatching(/being copied for a restore already/),
    });
    // Nothing was claimed or queued for it.
    expect((await ServerModel.findById(second.id).lean())?.restoringSince).toBeFalsy();
    expect(await AsyncJobModel.countDocuments({ "payload.serverId": second.id })).toBe(0);
    // Another user is not held back.
    const other = await strategy.restoreBackupViaWorker(backup, third.id, ["world"], new mongoose.Types.ObjectId().toString());

    open();
    expect((await jobEnded(copying._id.toString())).status).toBe("done");
    expect((await jobEnded(other._id.toString())).status).toBe("done");
    expect((await restored(backup, second.id)).status).toBe("done");
  }, 60_000);

  it("restores a backup of the panel's machine into a server on a node", async () => {
    const r = await nodeRunning();
    const local = await serverRecord(null, { "world/level.dat": "from the panel" });
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const backup = await madeBackup(local.id);
    expect(backup.host).toBeUndefined();

    const job = await restored(backup._id.toString(), onNode.id);

    expect(job.status).toBe("done");
    expect(await readFile(path.join(onNode.dir, "world", "level.dat"), "utf-8")).toBe("from the panel");
    expect(await filesIn(path.join(r.backups, "restores"))).toEqual([]);
    // Its copy was removed: nothing of it is listed with the node (#69).
    expect((await nodes.leftOnNode(r.nodeId)).restoreCopies).toEqual([]);
  }, 60_000);

  it("says a restore whose copy a node's disk has no room for in words the page knows, with the figures in the panel's log", async () => {
    const full = { unit: "bytes" as const, needed: 700 * MiB, free: 300 * MiB, promised: 0 };
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      backups: {
        ...host.backups,
        receive: async (_location, stream) => {
          await stream.cancel().catch(() => {});
          throw new HostError("REFUSED", "Not enough free space in the backup folder for this archive", {
            reason: "NO_DISK_ROOM",
            room: full,
          });
        },
      },
    }));
    const local = await serverRecord(null, { "world/level.dat": "from the panel" });
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const backup = await madeBackup(local.id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const job = await restored(backup._id.toString(), onNode.id);

      expect(job).toMatchObject({ status: "error", error: RESTORE_NO_ROOM_TEXT });
      expect(warn.mock.calls.map((call) => call.join(" ")).join("\n")).toMatch(/700 MiB needed.*300 MiB free/);
      expect(await readFile(path.join(onNode.dir, "world", "level.dat"), "utf-8")).toBe("node");
      // The server is free again.
      expect((await ServerModel.findById(onNode.id).lean())?.restoringSince).toBeFalsy();
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("restores a backup of one node into a server on another", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const onA = await serverRecord(a, { "world/level.dat": "from a" });
    const onB = await serverRecord(b, { "world/level.dat": "b" });
    const backup = await madeBackup(onA.id);

    const job = await restored(backup._id.toString(), onB.id);

    expect(job.status).toBe("done");
    expect(await readFile(path.join(onB.dir, "world", "level.dat"), "utf-8")).toBe("from a");
  }, 60_000);

  it("restores an imported archive into a server on a node", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const file = path.join(panelBackups, "imports", "imported.tar.gz");
    await writeTarGz(file, { "world/level.dat": "imported", "../outside.txt": "no" });
    const imported = await BackupModel.create({
      serverId: ZERO,
      name: "imported",
      filename: "imported.tar.gz",
      path: file,
      size: (await stat(file)).size,
      components: ["world"],
      status: "completed",
      strategy: "import",
      createdBy: OWNER,
    });

    const job = await restored(imported._id.toString(), onNode.id);

    expect(job.status).toBe("done");
    expect(await readFile(path.join(onNode.dir, "world", "level.dat"), "utf-8")).toBe("imported");
    expect(await readdir(path.join(r.data, "servers"))).not.toContain("outside.txt");
    expect(await readdir(r.data)).not.toContain("outside.txt");
  }, 60_000);

  it("restores a restore copy of the panel's machine into a server on a node, and says once that it was copied", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const location = restoreCopyLocation();
    await writeTarGz(path.join(panelBackups, location), { "world/level.dat": "converted", "config.yml": "no" });
    const said: string[][] = [];

    const job = await strategy.restoreArchiveViaWorker({ location }, onNode.id, ["world"], OWNER, {
      payload: { uploadId: "u-1" },
      // What the node holds of the copy when the panel's copy is no longer needed; then it goes.
      afterCopy: () => {
        said.push(readdirSync(path.join(r.backups, "restores")));
        rmSync(path.join(panelBackups, location));
      },
    });
    const ended = await jobEnded(job._id.toString());

    expect(ended.status).toBe("done");
    expect(await readFile(path.join(onNode.dir, "world", "level.dat"), "utf-8")).toBe("converted");
    expect(await readdir(onNode.dir)).not.toContain("config.yml");
    // Once, after the copy, while the node still had it.
    expect(said).toHaveLength(1);
    expect(said[0]).toHaveLength(1);
    expect(await filesIn(path.join(r.backups, "restores"))).toEqual([]);
    expect(await filesIn(path.join(panelBackups, "restores"))).toEqual([]);
    expect(ended.payload).toMatchObject({ uploadId: "u-1", serverId: onNode.id, components: ["world"], actorId: OWNER });
    expect((await ServerModel.findById(onNode.id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("says once, when no restore starts, that the archive is not needed any more", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    await ServerModel.updateOne({ _id: onNode.id }, { $set: { status: "running" } });
    let said = 0;

    await expect(
      strategy.restoreArchiveViaWorker({ location: restoreCopyLocation() }, onNode.id, ["world"], OWNER, {
        afterCopy: () => said++,
      }),
    ).rejects.toThrow(/must be stopped/);

    expect(said).toBe(1);
    expect(await AsyncJobModel.countDocuments({ "payload.serverId": onNode.id })).toBe(0);
    // A user's one copy at a time was given back.
    await ServerModel.updateOne({ _id: onNode.id }, { $set: { status: "stopped" } });
    const local = await serverRecord(null, { "world/level.dat": "x" });
    const backup = await madeBackup(local.id);
    expect((await restored(backup._id.toString(), onNode.id)).status).toBe("done");
  }, 60_000);

  it("is refused at once while the node the backup is on is away", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "x" });
    const local = await serverRecord(null);
    const backup = await madeBackup(onNode.id);
    await away(r);

    await expect(strategy.restoreBackupViaWorker(backup._id.toString(), local.id, ["world"], OWNER)).rejects.toMatchObject({
      code: "HOST_UNREACHABLE",
    });
    expect((await ServerModel.findById(local.id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("fails, and gives the server free, when the target node is revoked during the copy", async () => {
    const r = await nodeRunning();
    const local = await serverRecord(null, { "world/level.dat": randomBytes(12 * MiB).toString("base64") });
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const backup = await madeBackup(local.id);
    onPiece = async (method, index) => {
      if (method === "GET" && index === 1) {
        onPiece = null;
        await nodes.revokeNode(r.nodeId, OWNER);
      }
    };

    const job = await restored(backup._id.toString(), onNode.id);

    expect(job.status).toBe("error");
    expect(await readFile(path.join(onNode.dir, "world", "level.dat"), "utf-8")).toBe("node");
    expect((await ServerModel.findById(onNode.id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);
});

// ---------------------------------------------------------------------------
// What a user may do with a node's backups, through the routes the pages call
// ---------------------------------------------------------------------------

type RouteCtx = { params: Promise<Record<string, string>> };
const routeCtx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as RouteCtx;
const STRANGER = new mongoose.Types.ObjectId().toString();
const KEEPER = new mongoose.Types.ObjectId().toString();

/** Every backup call the node's host was asked, as "method". */
let asked: string[] = [];
function recording(host: Host): Host {
  const backups = Object.fromEntries(
    Object.entries(host.backups).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        asked.push(name);
        return (fn as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Host["backups"];
  return { ...host, backups };
}

async function routes() {
  return {
    download: await import("@/app/api/backups/[backupId]/download/route"),
    analyze: await import("@/app/api/backups/[backupId]/analyze/route"),
    share: await import("@/app/api/backups/[backupId]/share/route"),
    restoreTo: await import("@/app/api/backups/[backupId]/restore-to/[serverId]/route"),
    list: await import("@/app/api/backups/list/route"),
    serverBackups: await import("@/app/api/servers/[id]/backups/route"),
    serverBackup: await import("@/app/api/servers/[id]/backups/[backupId]/route"),
  };
}

const get = (url: string) => new NextRequest(`http://localhost${url}`);
const post = (url: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method: "POST",
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
const del = (url: string) => new NextRequest(`http://localhost${url}`, { method: "DELETE" });

describe("a node's backups, through the routes", () => {
  beforeAll(async () => {
    const { UserModel } = await import("@/lib/db/models/user");
    const { RoleModel } = await import("@/lib/db/models/role");
    await RoleModel.create({ name: "keepers", permissions: [{ name: "files.manage", allow: true }] } as never);
    for (const [id, name, roles] of [
      [OWNER, "owner", []],
      [STRANGER, "stranger", []],
      [KEEPER, "keeper", ["keepers"]],
    ] as const) {
      await UserModel.create({
        _id: id,
        username: name,
        email: `${name}@example.test`,
        passwordHash: "x",
        roles,
        permissions: [],
      } as never);
    }
  });

  afterEach(async () => {
    session.userId = "";
    asked = [];
    await BackupModel.deleteMany({});
    await ServerModel.deleteMany({});
    await AsyncJobModel.deleteMany({});
    await InstalledModuleModel.deleteMany({});
  });

  it("refuses everything to a user without the backup permission on the server, and asks the node nothing", async () => {
    const r = await nodeRunning("node-a", recording);
    const { id, server } = await serverRecord(r, { "world/level.dat": "level" });
    const own = await serverRecord(null);
    await ServerModel.updateOne(
      { _id: own.id },
      { $set: { access: [{ userId: STRANGER, permissions: ["server.backups"] }] } },
    );
    // Other rights on the server do not count.
    await ServerModel.updateOne({ _id: id }, { $set: { access: [{ userId: STRANGER, permissions: ["server.files", "server.console"] }] } });
    const backup = await madeBackup(id);
    const b = backup._id.toString();
    asked = [];
    pieces = [];
    session.userId = STRANGER;
    const rt = await routes();

    const answers = [
      await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b })),
      await rt.download.GET(get(`/api/backups/${b}/download?check=1`), routeCtx({ backupId: b })),
      await rt.analyze.GET(get(`/api/backups/${b}/analyze`), routeCtx({ backupId: b })),
      await rt.share.POST(post(`/api/backups/${b}/share`), routeCtx({ backupId: b })),
      await rt.restoreTo.POST(post(`/api/backups/${b}/restore-to/${own.id}`, { components: ["world"] }), routeCtx({ backupId: b, serverId: own.id })),
      await rt.serverBackups.GET(get(`/api/servers/${id}/backups`), routeCtx({ id })),
      await rt.serverBackups.POST(post(`/api/servers/${id}/backups`, { components: ["world"] }), routeCtx({ id })),
      await rt.serverBackup.GET(get(`/api/servers/${id}/backups/${b}`), routeCtx({ id, backupId: b })),
      await rt.serverBackup.DELETE(del(`/api/servers/${id}/backups/${b}`), routeCtx({ id, backupId: b })),
      await rt.serverBackup.POST(post(`/api/servers/${id}/backups/${b}`, {}), routeCtx({ id, backupId: b })),
    ];

    expect(answers.map((res) => res.status)).toEqual(Array(answers.length).fill(403));
    const listed = (await (await rt.list.GET(get("/api/backups/list"), routeCtx({}))).json()) as { _id: string }[];
    expect(listed.map((one) => one._id)).not.toContain(b);
    expect(asked).toEqual([]);
    expect(pieces).toEqual([]);
    expect(await BackupModel.countDocuments({ serverId: server._id })).toBe(1);
    await stat(path.join(r.backups, id, backup.filename));
  }, 60_000);

  it("gives the owner a node's backup with the checksum of the file on the node", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": randomBytes(3 * MiB).toString("base64") });
    const backup = await madeBackup(id);
    const b = backup._id.toString();
    session.userId = OWNER;
    const rt = await routes();

    const check = await rt.download.GET(get(`/api/backups/${b}/download?check=1`), routeCtx({ backupId: b }));
    expect(check.status).toBe(200);
    expect(await check.json()).toEqual({ ok: true });

    const res = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
    expect(res.status).toBe(200);
    const onNode = await readFile(path.join(r.backups, id, backup.filename));
    expect(res.headers.get("content-length")).toBe(String(onNode.byteLength));
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="${backup.filename}"; filename*=UTF-8''${encodeURIComponent(backup.filename)}`,
    );
    expect(sha(Buffer.from(await res.arrayBuffer()))).toBe(sha(onNode));
  }, 60_000);

  it("refuses a third download of the same user at once, before anything is opened", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": randomBytes(20 * MiB).toString("base64") });
    const backup = await madeBackup(id);
    const b = backup._id.toString();
    session.userId = OWNER;
    const rt = await routes();

    const first = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
    const second = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
    expect([first.status, second.status]).toEqual([200, 200]);
    const open = bulk.transferCount(r.nodeId);

    const check = await rt.download.GET(get(`/api/backups/${b}/download?check=1`), routeCtx({ backupId: b }));
    const third = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));

    for (const res of [check, third]) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/downloads open already/);
    }
    expect(bulk.transferCount(r.nodeId)).toBe(open);
    await first.body?.cancel();
    await second.body?.cancel();
  }, 60_000);

  it("says the node is away, and keeps the backup listed", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "x" });
    const backup = await madeBackup(id);
    const b = backup._id.toString();
    await away(r);
    session.userId = OWNER;
    const rt = await routes();

    const listed = (await (await rt.serverBackups.GET(get(`/api/servers/${id}/backups`), routeCtx({ id }))).json()) as {
      _id: string;
      node: unknown;
    }[];
    expect(listed.map((one) => [one._id, one.node])).toEqual([[b, { name: "node-a", reachable: false, removed: false }]]);
    const library = (await (await rt.list.GET(get("/api/backups/list"), routeCtx({}))).json()) as { _id: string; node: unknown }[];
    expect(library.map((one) => [one._id, one.node])).toEqual([[b, { name: "node-a", reachable: false, removed: false }]]);
    for (const res of [
      await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b })),
      await rt.download.GET(get(`/api/backups/${b}/download?check=1`), routeCtx({ backupId: b })),
      await rt.analyze.GET(get(`/api/backups/${b}/analyze`), routeCtx({ backupId: b })),
      await rt.serverBackup.DELETE(del(`/api/servers/${id}/backups/${b}`), routeCtx({ id, backupId: b })),
    ]) {
      expect(res.status).toBe(503);
    }
  }, 60_000);

  it("says on delete that the file stays on a removed node, not that it lies outside the backup folder", async () => {
    const r = await nodeRunning("node-c");
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const b = (await madeBackup(id))._id.toString();
    await nodes.revokeNode(r.nodeId, OWNER);
    session.userId = OWNER;
    const rt = await routes();

    const res = await rt.serverBackup.DELETE(del(`/api/servers/${id}/backups/${b}`), routeCtx({ id, backupId: b }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { fileLeftInPlace: boolean; where: string; message: string };
    expect(body).toMatchObject({ fileLeftInPlace: true, where: "removed-node" });
    expect(body.message).toMatch(/removed from the panel/);
    expect(body.message).not.toMatch(/outside the backup folder/);
  }, 60_000);

  it("names the node each backup is on, and none for the panel's machine", async () => {
    const r = await nodeRunning("node-b");
    const remote = await serverRecord(r, { "world/level.dat": "x" });
    const local = await serverRecord(null, { "world/level.dat": "y" });
    const onNode = (await madeBackup(remote.id))._id.toString();
    const here = (await madeBackup(local.id))._id.toString();
    session.userId = OWNER;
    const rt = await routes();

    const nodeList = (await (
      await rt.serverBackups.GET(get(`/api/servers/${remote.id}/backups`), routeCtx({ id: remote.id }))
    ).json()) as { _id: string; node: unknown }[];
    const localList = (await (
      await rt.serverBackups.GET(get(`/api/servers/${local.id}/backups`), routeCtx({ id: local.id }))
    ).json()) as { _id: string; node: unknown }[];
    const library = (await (await rt.list.GET(get("/api/backups/list"), routeCtx({}))).json()) as { _id: string; node: unknown }[];

    expect(nodeList.map((one) => [one._id, one.node])).toEqual([[onNode, { name: "node-b", reachable: true, removed: false }]]);
    expect(localList.map((one) => [one._id, one.node])).toEqual([[here, null]]);
    expect(Object.fromEntries(library.map((one) => [one._id, one.node]))).toEqual({
      [onNode]: { name: "node-b", reachable: true, removed: false },
      [here]: null,
    });
  }, 60_000);

  it("gives a backup of the panel's machine as it is on disk", async () => {
    const local = await serverRecord(null, { "world/level.dat": "local" });
    const backup = await madeBackup(local.id);
    const b = backup._id.toString();
    session.userId = OWNER;
    const rt = await routes();

    const res = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));

    expect(res.status).toBe(200);
    expect(sha(Buffer.from(await res.arrayBuffer()))).toBe(sha(await readFile(backup.path)));
  }, 60_000);

  it("gives an imported archive to its creator and to a keeper of files, not to others", async () => {
    const file = path.join(panelBackups, "imports", "mine.tar.gz");
    await writeTarGz(file, { "world/level.dat": "imported" });
    const imported = await BackupModel.create({
      serverId: ZERO,
      name: "mine",
      filename: "mine.tar.gz",
      path: file,
      size: (await stat(file)).size,
      components: ["world"],
      status: "completed",
      strategy: "import",
      createdBy: OWNER,
    });
    const b = imported._id.toString();
    const rt = await routes();

    const statusFor = async (user: string) => {
      session.userId = user;
      const res = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
      await res.body?.cancel();
      return res.status;
    };
    expect(await statusFor(OWNER)).toBe(200);
    expect(await statusFor(KEEPER)).toBe(200);
    expect(await statusFor(STRANGER)).toBe(403);
  });

  it("shares a node's backup through Paperview with the bytes of the file on the node", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": randomBytes(8 * MiB).toString("base64") });
    const backup = await madeBackup(id);
    const b = backup._id.toString();
    await InstalledModuleModel.create({
      moduleId: "paperview",
      name: "Paperview",
      version: "1.0.0",
      type: "docker",
      status: "running",
      internalUrl: "http://paperview.test",
      config: [{ key: "__API_KEY", value: "k" }],
      installedBy: OWNER,
    } as never);
    const chunks: Buffer[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://paperview.test/api/upload/chunk") {
        chunks[Number((init!.headers as Record<string, string>)["X-Chunk-Index"])] = Buffer.from(init!.body as ArrayBuffer);
        return new Response("{}", { status: 200 });
      }
      if (url === "http://paperview.test/api/shares") {
        return Response.json({ share: { _id: "share-1", title: "t" } });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    session.userId = OWNER;
    const rt = await routes();
    try {
      const res = await rt.share.POST(post(`/api/backups/${b}/share`), routeCtx({ backupId: b }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ shareUrl: "http://paperview.test/shares/share-1", shareId: "share-1" });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sha(Buffer.concat(chunks))).toBe(sha(await readFile(path.join(r.backups, id, backup.filename))));
    expect(chunks.length).toBeGreaterThan(1);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// A node that goes away while a job runs on it
// ---------------------------------------------------------------------------

/** A node whose backup jobs wait at a gate before they run. */
async function nodeWithGate(kind: "backup:create" | "backup:restore") {
  let say: (progress: { percent: number; message: string }) => void = () => {};
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  let entered = false;
  const r = await nodeRunning("node-a", (host) => ({
    ...host,
    backups: {
      ...host.backups,
      runJob: async (job, sink) => {
        if (job.type === kind) {
          entered = true;
          say = (progress) => sink?.onProgress?.(progress);
          await opened;
        }
        return host.backups.runJob(job, sink);
      },
    },
  }));
  return { r, open, entered: () => entered, say: (progress: { percent: number; message: string }) => say(progress) };
}

/** The panel loses its node: no request comes through, and it is marked offline at once. */
function goAway(nodeId: string) {
  down = true;
  presence.checkOffline(Date.now() + 10 * 60_000);
  expect(presence.isOnline(nodeId)).toBe(false);
}

async function comeBack(nodeId: string) {
  down = false;
  await until(() => presence.isOnline(nodeId) && !presence.isFresh(nodeId), 15_000);
}

describe("a node that goes away while a job runs on it", () => {
  afterEach(async () => {
    down = false;
    saves.through = true;
    saves.on = [];
    await BackupModel.deleteMany({});
    await ServerModel.deleteMany({});
    await AsyncJobModel.deleteMany({});
  });

  it("keeps its server blocked during a restore, and gives it free once the node says the restore has ended", async () => {
    const { r, open, entered } = await nodeWithGate("backup:restore");
    const { id, dir } = await serverRecord(r, { "world/level.dat": "level" });
    const backup = await madeBackup(id);
    await writeFile(path.join(dir, "world/level.dat"), "changed");
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), id, ["world"], OWNER);
    await until(() => entered());

    goAway(r.nodeId);
    const failed = await jobEnded(job._id.toString());
    expect(failed.status).toBe("error");
    expect(failed.error).toMatch(/may be partly restored/);
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeTruthy();

    // Back, with the restore still under way there: the server stays blocked.
    await comeBack(r.nodeId);
    await new Promise((res) => setTimeout(res, 500));
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeTruthy();
    const { startServer } = await import("@/lib/services/server.service");
    await expect(startServer(id, OWNER)).rejects.toThrow(restores.RESTORE_IN_PROGRESS);

    open();
    await until(async () => !(await ServerModel.findById(id).lean())?.restoringSince, 15_000);
    expect(await readFile(path.join(dir, "world/level.dat"), "utf8")).toBe("level");
  }, 60_000);

  it("keeps a node's server blocked when the panel restarts during its restore, and only a server here is given free", async () => {
    const { r, open, entered } = await nodeWithGate("backup:restore");
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const here = await serverRecord(null);
    await ServerModel.updateOne({ _id: here.id }, { $set: { restoringSince: new Date() } });
    const backup = await madeBackup(id);
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), id, ["world"], OWNER);
    await until(() => entered());

    // The panel stops: what it waited for is dropped and what it held in memory is gone.
    outbox.dropAll();
    await jobEnded(job._id.toString());
    restores.forgetHeldRestores();
    await AsyncJobModel.updateOne({ _id: job._id }, { $set: { status: "running" }, $unset: { error: 1 } });
    await jobsRunner.resetStuckJobs();

    const after = await AsyncJobModel.findById(job._id).lean();
    expect(after?.status).toBe("error");
    expect(after?.error).toMatch(/may be partly restored/);
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeTruthy();
    expect((await ServerModel.findById(here.id).lean())?.restoringSince).toBeFalsy();

    await settle.settleBackupsOf(r.nodeId);
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeTruthy();
    open();
    await until(async () => !(await ServerModel.findById(id).lean())?.restoringSince, 15_000);
  }, 60_000);

  it("says on the server's page the last progress it saw of a restore it lost sight of in a restart, until it has ended (#69)", async () => {
    const { r, open, entered } = await nodeWithGate("backup:restore");
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const backup = await madeBackup(id);
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), id, ["world"], OWNER);
    await until(() => entered());
    const server = async () => (await ServerModel.findById(id).lean())!;
    // Followed by this panel: nothing to say.
    expect(await restores.restoreLeftToNode(await server())).toBeNull();
    // The last the panel saw of it.
    await AsyncJobModel.updateOne({ _id: job._id }, { $set: { progress: 63, message: "Extracting world" } });
    const seen = (await AsyncJobModel.findById(job._id).lean())!;

    // The panel stops.
    outbox.dropAll();
    await jobEnded(job._id.toString());
    restores.forgetHeldRestores();
    await AsyncJobModel.updateOne(
      { _id: job._id },
      { $set: { status: "running", progress: 63, message: "Extracting world" }, $unset: { error: 1 } },
    );
    await jobsRunner.resetStuckJobs();

    // A runner that cannot say how far a restore is now (before protocol 5).
    const support = await import("@/lib/nodes/runner-support");
    support.noteRunner(r.nodeId, { ...support.runnerFactsOf(r.nodeId)!, protocol: 4 });
    const left = await restores.restoreLeftToNode(await server());
    expect(left).toMatchObject({
      since: (await server()).restoringSince!.toISOString(),
      percent: 63,
      message: "Extracting world",
    });
    expect(Date.parse(left!.at!)).toBeGreaterThanOrEqual(seen.updatedAt.getTime());
    // Who may not see the server's backups hears only that it runs (sec 5).
    expect(await restores.restoreLeftToNode(await server(), false)).toEqual({
      since: left!.since,
      percent: null,
      message: null,
      at: null,
      detailed: false,
    });

    open();
    await until(async () => !(await server()).restoringSince, 15_000);
    expect(await restores.restoreLeftToNode(await server())).toBeNull();
  }, 60_000);

  it("says how far a restore is that goes on on a node while the panel restarts, as the node says it now (#140)", async () => {
    const { r, open, entered, say } = await nodeWithGate("backup:restore");
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    const backup = await madeBackup(id);
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), id, ["world"], OWNER);
    await until(() => entered());
    const server = async () => (await ServerModel.findById(id).lean())!;

    // The panel stops; the last it saw stays with the job.
    outbox.dropAll();
    await jobEnded(job._id.toString());
    restores.forgetHeldRestores();
    await AsyncJobModel.updateOne(
      { _id: job._id },
      { $set: { status: "running", progress: 20, message: "Extracting config" }, $unset: { error: 1 } },
    );
    await jobsRunner.resetStuckJobs();

    // The node goes on, and says so when it is asked.
    expect(await restores.restoreLeftToNode(await server())).toMatchObject({ live: true, percent: null, message: null });
    say({ percent: 63.4, message: "Extracting world" });
    const before = Date.now();
    const now = await restores.restoreLeftToNode(await server());
    expect(now).toMatchObject({ live: true, percent: 63, message: "Extracting world", detailed: true });
    expect(Date.parse(now!.at!)).toBeGreaterThanOrEqual(before);
    say({ percent: 80, message: "Extracting world" });
    expect(await restores.restoreLeftToNode(await server())).toMatchObject({ live: true, percent: 80 });
    // Who may not see the server's backups hears nothing of it.
    const others = await restores.restoreLeftToNode(await server(), false);
    expect(others).toMatchObject({ percent: null, message: null, detailed: false });
    expect(others).not.toHaveProperty("live");

    // A runner from before it can say: the last the panel saw, as before.
    const support = await import("@/lib/nodes/runner-support");
    const facts = support.runnerFactsOf(r.nodeId)!;
    support.noteRunner(r.nodeId, { ...facts, protocol: 4 });
    const last = await restores.restoreLeftToNode(await server());
    expect(last).toMatchObject({ percent: 20, message: "Extracting config" });
    expect(last).not.toHaveProperty("live");
    support.noteRunner(r.nodeId, facts);

    // Away: the last the panel saw as well, and at once.
    goAway(r.nodeId);
    expect(await restores.restoreLeftToNode(await server())).toMatchObject({ percent: 20 });
    await comeBack(r.nodeId);

    open();
    await until(async () => !(await server()).restoringSince, 15_000);
    expect(await restores.restoreLeftToNode(await server())).toBeNull();
  }, 60_000);

  it("lists a restore copy the panel did not see removed with what is left on its node, also once that is revoked (#69)", async () => {
    const { r, entered } = await nodeWithGate("backup:restore");
    const local = await serverRecord(null, { "world/level.dat": "from the panel" });
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const backup = await madeBackup(local.id);
    const { RestoreCopyModel } = await import("@/lib/db/models/restore-copy");
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), onNode.id, ["world"], OWNER);
    await until(() => entered());
    // Copied there, and recorded before it was.
    const [copy] = await filesIn(path.join(r.backups, "restores"));
    expect(copy).toBeDefined();
    const recorded = await RestoreCopyModel.findOne({ host: r.nodeId }).lean();
    expect(recorded).toMatchObject({ location: `restores/${copy}` });

    // The node goes away during the restore: the copy cannot be removed, and stays listed.
    goAway(r.nodeId);
    await jobEnded(job._id.toString());
    expect((await nodes.leftOnNode(r.nodeId)).restoreCopies).toEqual([
      expect.objectContaining({ location: `restores/${copy}`, serverName: onNode.server.name }),
    ]);

    // Revoked: still listed, and never removed by the panel.
    await nodes.revokeNode(r.nodeId, OWNER);
    const left = await nodes.leftOnNode(r.nodeId);
    expect(left.restoreCopies.map((c) => c.location)).toEqual([`restores/${copy}`]);
    expect(left.restoreCopies[0].size).toBeGreaterThan(0);
    expect(await filesIn(path.join(r.backups, "restores"))).toEqual([copy]);
  }, 60_000);

  it("keeps autosave's mark during a backup of a running server, sends save-on when the node is back, and removes what the job left", async () => {
    const { r, open, entered } = await nodeWithGate("backup:create");
    const { id } = await serverRecord(r, { "world/level.dat": "level" });
    await ServerModel.updateOne({ _id: id }, { $set: { status: "running" } });
    saves.through = false;
    const started = await strategy.createBackupWithStrategy(id, ["world"], OWNER);
    await until(() => entered());

    goAway(r.nodeId);
    const failed = await backupEnded(started._id.toString());
    expect(failed.status).toBe("failed");
    expect(failed.archiveLeft).toBe(true);
    await until(() => saves.on.length === 1);
    expect((await BackupModel.findById(started._id).lean())?.saveOffIssued).toBe(true);

    // The job goes on there and finishes its archive while the panel cannot see it.
    saves.through = true;
    open();
    await until(async () => (await filesIn(path.join(r.backups, id))).some((f) => f.endsWith(".tar.gz")));
    await comeBack(r.nodeId);

    await until(async () => (await BackupModel.findById(started._id).lean())?.saveOffIssued === false, 15_000);
    expect(saves.on).toEqual([id, id]);
    // The mark goes once the archive is gone.
    await until(async () => !(await BackupModel.findById(started._id).lean())?.archiveLeft, 15_000);
    expect(await filesIn(path.join(r.backups, id))).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The checksum of a node's backup: kept when it is made, checked on every
// copy between hosts, every download and share, and before every restore
// ---------------------------------------------------------------------------

describe("the checksum of a backup with a node", () => {
  beforeAll(async () => {
    const { UserModel } = await import("@/lib/db/models/user");
    await UserModel.updateOne(
      { _id: OWNER },
      { $setOnInsert: { username: "owner", email: "owner@example.test", passwordHash: "x", roles: [], permissions: [] } },
      { upsert: true },
    );
  });

  afterEach(async () => {
    session.userId = "";
    await BackupModel.deleteMany({});
    await ServerModel.deleteMany({});
    await AsyncJobModel.deleteMany({});
    await InstalledModuleModel.deleteMany({});
  });

  /** Another whole archive in the place of the backup's own, as a taken-over node could put there. */
  async function alter(file: string) {
    await rm(file);
    await writeTarGz(file, { "world/level.dat": "altered" });
  }

  it("is the one the runner says it wrote, for a backup made on the node", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": "level" });

    const backup = await madeBackup(id);

    expect(backup.sha256).toBe(sha(await readFile(path.join(r.backups, id, backup.filename))));
  }, 60_000);

  it("fails the copy of a node's archive that changed into a server on the panel's machine: nothing is restored or kept", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "from the node" });
    const local = await serverRecord(null, { "world/level.dat": "local" });
    const backup = await madeBackup(onNode.id);
    await alter(path.join(r.backups, onNode.id, backup.filename));

    const job = await restored(backup._id.toString(), local.id);

    expect(job.status).toBe("error");
    expect(job.error).toBe(ARCHIVE_CHANGED);
    expect(await readFile(path.join(local.dir, "world", "level.dat"), "utf-8")).toBe("local");
    expect(await filesIn(path.join(panelBackups, "restores"))).toEqual([]);
    expect((await ServerModel.findById(local.id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("fails the copy of a node's archive that changed into a server on another node", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const onA = await serverRecord(a, { "world/level.dat": "from a" });
    const onB = await serverRecord(b, { "world/level.dat": "b" });
    const backup = await madeBackup(onA.id);
    await alter(path.join(a.backups, onA.id, backup.filename));

    const job = await restored(backup._id.toString(), onB.id);

    expect(job.status).toBe("error");
    expect(job.error).toBe(ARCHIVE_CHANGED);
    expect(await readFile(path.join(onB.dir, "world", "level.dat"), "utf-8")).toBe("b");
    await until(async () => (await filesIn(path.join(b.backups, "restores"))).length === 0);
    expect((await ServerModel.findById(onB.id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("fails the copy of an archive of the panel's machine that changed into a server on a node", async () => {
    const r = await nodeRunning();
    const local = await serverRecord(null, { "world/level.dat": "from the panel" });
    const onNode = await serverRecord(r, { "world/level.dat": "node" });
    const backup = await madeBackup(local.id);
    await alter(backup.path);

    const job = await restored(backup._id.toString(), onNode.id);

    expect(job.status).toBe("error");
    expect(job.error).toBe(ARCHIVE_CHANGED);
    expect(await readFile(path.join(onNode.dir, "world", "level.dat"), "utf-8")).toBe("node");
    await until(async () => (await filesIn(path.join(r.backups, "restores"))).length === 0);
  }, 60_000);

  it("does not restore on the node from its archive that changed there: nothing is unpacked, the server is free", async () => {
    const r = await nodeRunning();
    const { id, dir } = await serverRecord(r, { "world/level.dat": "made" });
    const backup = await madeBackup(id);
    await alter(path.join(r.backups, id, backup.filename));
    await writeFile(path.join(dir, "world", "level.dat"), "current");

    const job = await restored(backup._id.toString(), id);

    expect(job.status).toBe("error");
    expect(job.error).toBe(ARCHIVE_CHANGED);
    expect(await readFile(path.join(dir, "world", "level.dat"), "utf-8")).toBe("current");
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeFalsy();
  }, 60_000);

  it("gives the server free, with nothing unpacked, when the node goes away while it checks its archive", async () => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    let entered = false;
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        checksumArchive: async (location: string) => {
          entered = true;
          await opened;
          return host.transfer.checksumArchive(location);
        },
      },
    }));
    const { id, dir } = await serverRecord(r, { "world/level.dat": "made" });
    const backup = await madeBackup(id);
    await writeFile(path.join(dir, "world", "level.dat"), "current");
    const job = await strategy.restoreBackupViaWorker(backup._id.toString(), id, ["world"], OWNER);
    await until(() => entered);

    goAway(r.nodeId);
    const failed = await jobEnded(job._id.toString());
    down = false;
    open();

    expect(failed.status).toBe("error");
    // Neither a copy nor a restore was under way: nothing of either is said.
    expect(failed.error).not.toMatch(/copied|partly restored/);
    expect((await ServerModel.findById(id).lean())?.restoringSince).toBeFalsy();
    expect(await readFile(path.join(dir, "world", "level.dat"), "utf-8")).toBe("current");
  }, 60_000);

  it("ends the download of a node's archive that changed with an error, short of its last bytes", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": randomBytes(MiB).toString("base64") });
    const backup = await madeBackup(id);
    const file = path.join(r.backups, id, backup.filename);
    await rm(file);
    await writeTarGz(file, { "world/level.dat": randomBytes(MiB).toString("base64") });
    const b = backup._id.toString();
    session.userId = OWNER;
    const rt = await routes();

    const res = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
    expect(res.status).toBe(200);
    const parts: Uint8Array[] = [];
    const reader = res.body!.getReader();
    let failed: unknown = null;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
    } catch (err) {
      failed = err;
    }

    expect(failed).toMatchObject({ message: ARCHIVE_CHANGED });
    expect(Buffer.concat(parts).byteLength).toBeLessThan(Number(res.headers.get("content-length")));
  }, 60_000);

  it("does not share a node's archive that changed through Paperview", async () => {
    const r = await nodeRunning();
    const { id } = await serverRecord(r, { "world/level.dat": randomBytes(MiB).toString("base64") });
    const backup = await madeBackup(id);
    await alter(path.join(r.backups, id, backup.filename));
    const b = backup._id.toString();
    await InstalledModuleModel.create({
      moduleId: "paperview",
      name: "Paperview",
      version: "1.0.0",
      type: "docker",
      status: "running",
      internalUrl: "http://paperview.test",
      config: [{ key: "__API_KEY", value: "k" }],
      installedBy: OWNER,
    } as never);
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://paperview.test/")) {
        asked.push(url);
        return url.endsWith("/api/shares") ? Response.json({ share: { _id: "share-1", title: "t" } }) : new Response("{}");
      }
      return realFetch(input, init);
    }) as typeof fetch;
    session.userId = OWNER;
    const rt = await routes();
    let res: Response;
    try {
      res = await rt.share.POST(post(`/api/backups/${b}/share`), routeCtx({ backupId: b }));
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: ARCHIVE_CHANGED, code: "ARCHIVE_CHANGED" });
    expect(asked).not.toContain("http://paperview.test/api/shares");
    expect((await BackupModel.findById(b).lean())?.shareUrl).toBeUndefined();
  }, 60_000);

  it("shares a node's backup in one of the user's transfer slots there, and never asks the node to hash it whole first", async () => {
    // A share is one read of the archive, as a download is: a share sent
    // again and again cannot keep the node reading it.
    let hashed = 0;
    const r = await nodeRunning("node-a", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        checksumArchive: async (location: string) => {
          hashed++;
          return host.transfer.checksumArchive(location);
        },
      },
    }));
    const { id } = await serverRecord(r, { "world/level.dat": randomBytes(20 * MiB).toString("base64") });
    const backup = await madeBackup(id);
    const b = backup._id.toString();
    await InstalledModuleModel.create({
      moduleId: "paperview",
      name: "Paperview",
      version: "1.0.0",
      type: "docker",
      status: "running",
      internalUrl: "http://paperview.test",
      config: [{ key: "__API_KEY", value: "k" }],
      installedBy: OWNER,
    } as never);
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://paperview.test/")) {
        asked.push(url);
        return url.endsWith("/api/shares") ? Response.json({ share: { _id: "share-1", title: "t" } }) : new Response("{}");
      }
      return realFetch(input, init);
    }) as typeof fetch;
    session.userId = OWNER;
    const rt = await routes();
    try {
      // The user's two transfers of that node are taken: the share waits for none, and reads nothing.
      const first = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
      const second = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
      expect([first.status, second.status]).toEqual([200, 200]);
      const refused = await rt.share.POST(post(`/api/backups/${b}/share`), routeCtx({ backupId: b }));
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toMatch(/downloads open already/);
      expect(asked.filter((url) => url.endsWith("/api/upload/chunk"))).toEqual([]);
      await first.body?.cancel();
      await second.body?.cancel();
      await until(() => bulk.transferCount(r.nodeId) === 0);

      const shared = await rt.share.POST(post(`/api/backups/${b}/share`), routeCtx({ backupId: b }));
      expect(shared.status).toBe(200);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(hashed).toBe(0);
    expect(asked).toContain("http://paperview.test/api/shares");
  }, 60_000);

  it("restores and downloads a node's backup without a checksum (made by a runner of before) as before", async () => {
    const r = await nodeRunning();
    const onNode = await serverRecord(r, { "world/level.dat": "from the node" });
    const local = await serverRecord(null, { "world/level.dat": "local" });
    const backup = await madeBackup(onNode.id);
    await BackupModel.updateOne({ _id: backup._id }, { $unset: { sha256: 1 } });
    const b = backup._id.toString();

    const job = await restored(b, local.id);
    expect(job.status).toBe("done");
    expect(await readFile(path.join(local.dir, "world", "level.dat"), "utf-8")).toBe("from the node");

    session.userId = OWNER;
    const rt = await routes();
    const res = await rt.download.GET(get(`/api/backups/${b}/download`), routeCtx({ backupId: b }));
    expect(res.status).toBe(200);
    expect(sha(Buffer.from(await res.arrayBuffer()))).toBe(sha(await readFile(path.join(r.backups, onNode.id, backup.filename))));
  }, 60_000);
});
