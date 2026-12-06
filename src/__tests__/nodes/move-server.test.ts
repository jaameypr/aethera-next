import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import type { Host } from "@/host/types";
import { fakeHost } from "./harness/fake-host";

// Moving a server (design 6.7) and emptying a host, with runners in this
// process: the panel's real routes (bulk pieces included), real folders and
// archives on each host, containers in memory. Data goes source → panel →
// target; nothing on the source is deleted before the target was verified
// and a user confirmed.

const session = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: unknown, ctx: { session: { userId: string }; params: unknown }) => Promise<Response>) =>
    async (req: unknown, ctx: { params: Promise<unknown> | unknown }) =>
      handler(req, { session: { userId: session.userId }, params: await ctx.params }),
}));
vi.mock("@/lib/services/discord-module.service", () => ({
  sendServerEventToDiscordModule: vi.fn().mockResolvedValue(undefined),
}));

let mongo: MongoMemoryServer;
let moves: typeof import("@/lib/services/server-move.service");
let empty: typeof import("@/lib/services/host-empty.service");
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let sessions: typeof import("@/lib/nodes/sessions");
let limits: typeof import("@/lib/nodes/limits");
let presence: typeof import("@/lib/nodes/presence");
let transfer: typeof import("@/lib/nodes/transfer");
let hosts: typeof import("@/lib/hosts");
let runner: typeof import("@/host/runner/runner");
let enrollment: typeof import("@/host/runner/enroll");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let ServerMoveModel: typeof import("@/lib/db/models/server-move").ServerMoveModel;
let HostEmptyRunModel: typeof import("@/lib/db/models/host-empty-run").HostEmptyRunModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();
const bulkRoutes = {} as Record<"PUT" | "GET", Handler>;
const PANEL = "https://panel.test";
const OWNER = new mongoose.Types.ObjectId().toString();

/** Called as a piece request comes, before it is answered. */
let onPiece: ((method: "GET" | "PUT", index: number, nodeId: string) => Promise<void> | void) | null = null;
let cutPieces: { method: "GET" | "PUT"; index: number }[] = [];

function abortable(answer: Promise<Response>, signal: AbortSignal | null | undefined): Promise<Response> {
  if (!signal) return answer;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new DOMException("This operation was aborted", "AbortError"));
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

/** A runner's fetch: who sends is known by the runner it belongs to. */
function fetchOf(r: () => Running | undefined): typeof fetch {
  return (input, init) => abortable(route(input, init, r), init?.signal);
}

async function route(input: RequestInfo | URL, init: RequestInit | undefined, r: () => Running | undefined) {
  const me = r();
  if (me?.away) throw new TypeError("fetch failed: the panel cannot be reached");
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const bulkPath = /^\/api\/runner\/bulk\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (bulkPath) {
    const method = (init?.method ?? "GET") as "GET" | "PUT";
    const [, id, index] = bulkPath;
    await onPiece?.(method, Number(index), me?.nodeId ?? "");
    const at = cutPieces.findIndex((c) => c.method === method && c.index === Number(index));
    if (at >= 0) {
      cutPieces.splice(at, 1);
      throw new TypeError("fetch failed: other side closed");
    }
    return bulkRoutes[method](new NextRequest(url, init as never), { params: Promise.resolve({ transfer: id, index }) });
  }
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
}

let root: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-move-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "panel", "servers");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "panel", "backups");
  await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
  await mkdir(process.env.AETHERA_BACKUP_DIR, { recursive: true });
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  moves = await import("@/lib/services/server-move.service");
  empty = await import("@/lib/services/host-empty.service");
  nodes = await import("@/lib/nodes/node.service");
  outbox = await import("@/lib/nodes/outbox");
  sessions = await import("@/lib/nodes/sessions");
  limits = await import("@/lib/nodes/limits");
  presence = await import("@/lib/nodes/presence");
  transfer = await import("@/lib/nodes/transfer");
  hosts = await import("@/lib/hosts");
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  ServerMoveModel = (await import("@/lib/db/models/server-move")).ServerMoveModel;
  HostEmptyRunModel = (await import("@/lib/db/models/host-empty-run")).HostEmptyRunModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.create({ name: "Proj", key: "proj", owner: OWNER, members: [] });
  await ProjectModel.create({ name: "Other", key: "other", owner: OWNER, members: [] });

  for (const [path_, file] of [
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
    handlers.set(path_, (await import(`@/app/api/runner/${file}/route`)).POST as Handler);
  }
  const pieceRoute = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  bulkRoutes.PUT = pieceRoute.PUT as unknown as Handler;
  bulkRoutes.GET = pieceRoute.GET as unknown as Handler;

  // The panel's own machine: its files and archives are real, its Docker is not asked here.
  vi.spyOn(hosts.getLocalHost().ports, "check").mockResolvedValue({ status: "free" });
  moves.moveTiming.startTimeoutMs = 2_000;
  moves.moveTiming.startPollMs = 30;
  moves.moveTiming.retryMs = 100;
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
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
  name: string;
  nodeId: string;
  stateDir: string;
  data: string;
  fake: ReturnType<typeof fakeHost>;
  /** Whether a deployed container says it is up. */
  comesUp: boolean;
  /** While true, nothing of this runner reaches the panel. */
  away: boolean;
  stop: AbortController;
  logs: string[];
  done?: Promise<unknown>;
  /** What the panel asked this node's transfer group, in order. */
  calls: string[];
}

const running: Running[] = [];
let counter = 0;

function nodeHost(r: Running, tamper: (host: Host) => Host): Host {
  const servers = path.join(r.data, "servers");
  const dirOf = (projectKey: string, identifier: string) => path.join(servers, `${projectKey}-${identifier}`);
  const local = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => servers,
      getBackupDir: () => path.join(r.data, "backups"),
      getUploadDir: () => path.join(r.data, "uploads"),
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
  const containers = r.fake.host.containers;
  const recorded = Object.fromEntries(
    Object.entries(local.transfer).map(([name, fn]) => [
      name,
      (...args: unknown[]) => {
        r.calls.push(name);
        return (fn as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as Host["transfer"];
  const host: Host = {
    ...local,
    transfer: recorded,
    backups: {
      ...local.backups,
      remove: async (location) => {
        r.calls.push("backups.remove");
        return local.backups.remove(location);
      },
    },
    containers: {
      ...containers,
      deploy: async (server, spec) => {
        const deployed = await containers.deploy(server, spec);
        if (r.comesUp) r.fake.say(deployed.containerId, 'Done (0.1s)! For help, type "help"');
        else r.fake.exit(deployed.containerId);
        return deployed;
      },
    },
    ports: r.fake.host.ports,
    system: { ...r.fake.host.system, capacity: local.system.capacity },
  };
  return tamper(guardHost(host));
}

async function nodeRunning(name: string, tamper: (host: Host) => Host = (h) => h): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, OWNER);
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-node-"));
  const me: { r?: Running } = {};
  const fetch_ = fetchOf(() => me.r);
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: fetch_ });
  const data = path.join(root, `node-${++counter}`);
  await mkdir(path.join(data, "servers"), { recursive: true });
  await mkdir(path.join(data, "backups"), { recursive: true });
  const r: Running = {
    name,
    nodeId,
    stateDir,
    data,
    fake: fakeHost(name),
    comesUp: true,
    away: false,
    stop: new AbortController(),
    logs: [],
    calls: [],
  };
  me.r = r;
  running.push(r);
  r.done = runner.runRunner({
    stateDir,
    host: nodeHost(r, tamper),
    fetch: fetch_,
    signal: r.stop.signal,
    timing: TIMING,
    transferTiming: { retryMs: [20, 20, 20], busyMs: 20 },
    log: (line) => r.logs.push(line),
    bootId: async () => null,
  });
  await until(() => presence.isOnline(nodeId) && !presence.isFresh(nodeId));
  return r;
}

/** The node goes away: nothing of its runner reaches the panel, and the panel forgets it was there. */
async function away(r: Running) {
  r.away = true;
  const end = Date.now() + 10_000;
  for (let quiet = 0; quiet < 3; ) {
    if (Date.now() > end) throw new Error("The node kept being seen");
    presence.forget(r.nodeId);
    await new Promise((res) => setTimeout(res, 100));
    quiet = presence.isOnline(r.nodeId) ? 0 : quiet + 1;
  }
}

async function back(r: Running) {
  r.away = false;
  await until(() => presence.isOnline(r.nodeId));
}

async function until<T>(check: () => Promise<T | undefined | false | null> | T | undefined | false | null, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out. Runners said:\n${running.flatMap((r) => r.logs).join("\n")}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await ServerModel.deleteMany({});
  await BackupModel.deleteMany({});
  await ServerMoveModel.deleteMany({});
  await HostEmptyRunModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  onPiece = null;
  cutPieces = [];
  session.userId = OWNER;
});

afterEach(async () => {
  for (const r of running.splice(0)) {
    r.stop.abort();
    await Promise.race([r.done?.catch(() => {}), new Promise((res) => setTimeout(res, 3_000))]);
    await rm(r.stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  presence.forgetAll();
  outbox.dropAll();
  transfer.forgetTransfers();
});

// ---------------------------------------------------------------------------
// What is on the hosts
// ---------------------------------------------------------------------------

const WORLD: Record<string, string | Uint8Array> = {
  "server.properties": "motd=hello\nserver-port=25565\n",
  "world/level.dat": new Uint8Array(4096).map((_, i) => i % 251),
  "world/region/r.0.0.mca": new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7) % 256),
  "world/session.lock": "lock",
  "plugins/Essentials/config.yml": "a: 1\n",
  "Name with spaces and Ümlaut.txt": "ü",
  "empty-folder/": "",
};

function serversDir(where: Running | "local"): string {
  return where === "local" ? process.env.AETHERA_DATA_DIR! : path.join(where.data, "servers");
}

function backupsDir(where: Running | "local"): string {
  return where === "local" ? process.env.AETHERA_BACKUP_DIR! : path.join(where.data, "backups");
}

function hostId(where: Running | "local"): string {
  return where === "local" ? "local" : where.nodeId;
}

async function writeTree(dir: string, files: Record<string, string | Uint8Array>) {
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    if (file.endsWith("/")) {
      await mkdir(path.join(dir, file), { recursive: true });
      continue;
    }
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
}

/** Every file and folder under `dir` with its content's SHA-256: what "the same files" means here. */
async function treeOf(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string, rel: string) => {
    for (const entry of (await readdir(at, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out[`${r}/`] = "";
        await walk(path.join(at, entry.name), r);
      } else {
        out[r] = createHash("sha256").update(await readFile(path.join(at, entry.name))).digest("hex");
      }
    }
  };
  await walk(dir, "");
  return out;
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

let port = 26000;

/** A server on a host with its folder and `backups` archives there. */
async function serverOn(
  where: Running | "local",
  options: { running?: boolean; backups?: number; projectKey?: string; identifier?: string } = {},
) {
  const identifier = options.identifier ?? `mc${++counter}`;
  const projectKey = options.projectKey ?? "proj";
  const server = await ServerModel.create({
    name: identifier,
    projectKey,
    identifier,
    runtime: "minecraft",
    serverType: "vanilla",
    version: "1.21.4",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: port++,
    memory: 1024,
    status: "stopped",
    access: [],
    ...(where === "local" ? {} : { host: where.nodeId }),
  });
  const dir = path.join(serversDir(where), `${projectKey}-${identifier}`);
  await writeTree(dir, WORLD);
  const archives: { id: string; location: string; bytes: Buffer }[] = [];
  for (let i = 0; i < (options.backups ?? 0); i++) {
    const location = `${server._id.toString()}/backup-${i}.tar.gz`;
    const bytes = Buffer.from(`archive ${i} of ${identifier} `.repeat(1000 + i));
    await mkdir(path.join(backupsDir(where), server._id.toString()), { recursive: true });
    await writeFile(path.join(backupsDir(where), location), bytes);
    const backup = await BackupModel.create({
      serverId: server._id,
      name: identifier,
      filename: `backup-${i}.tar.gz`,
      path: hosts.recordPath(hostId(where) === "local" ? null : hostId(where), location),
      size: bytes.length,
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: OWNER,
      ...(where === "local" ? {} : { host: where.nodeId }),
    });
    archives.push({ id: backup._id.toString(), location, bytes });
  }
  if (options.running) {
    const servers = await import("@/lib/services/server.service");
    await servers.beginStartServer(server._id.toString(), OWNER);
    await until(async () => (await ServerModel.findById(server._id).lean())?.status === "running");
  }
  return { server, id: server._id.toString(), dir, archives };
}

async function moveOf(serverId: string) {
  return ServerMoveModel.findOne({ serverId }).sort({ createdAt: -1 }).lean();
}

async function finished(serverId: string, ms = 20_000) {
  return until(async () => {
    const move = await moveOf(serverId);
    return move && !["moving", "reverting", "confirming"].includes(move.state) ? move : null;
  }, ms);
}

function leftDir(where: Running | "local", moveId: string): string {
  return path.join(serversDir(where), `.aethera-left-${moveId}`);
}

function stagingDir(where: Running | "local", moveId: string): string {
  return path.join(serversDir(where), `.aethera-move-${moveId}`);
}

/** No folder of a move is left on the host. */
async function noMoveFolders(where: Running | "local"): Promise<string[]> {
  return (await readdir(serversDir(where))).filter((n) => n.startsWith(".aethera-"));
}

// ---------------------------------------------------------------------------
// The good case
// ---------------------------------------------------------------------------

describe("moving a stopped server", () => {
  it("between two nodes: the same files and backups by checksum, and the source copy stays until confirmed", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir, archives } = await serverOn(a, { backups: 2 });
    const before = await treeOf(dir);

    const view = await moves.requestMove(id, b.nodeId, OWNER);
    expect(view.state).toBe("moving");
    expect(await moves.activeMoveCount()).toBe(1);
    const move = await finished(id);
    expect(await moves.activeMoveCount()).toBe(0);
    // What a move of the panel waits for: the copy left behind, until confirmed.
    expect(await moves.movesAwaitingConfirmation()).toBe(1);
    expect(move.state).toBe("moved");
    expect(move.error).toBeUndefined();

    // On the target: the same files, the server's record and its backups there.
    const server = await ServerModel.findById(id).lean();
    expect(server?.host).toBe(b.nodeId);
    expect(server?.move).toBeFalsy();
    expect(await treeOf(path.join(serversDir(b), `proj-${server!.identifier}`))).toEqual(before);
    for (const archive of archives) {
      const record = await BackupModel.findById(archive.id).lean();
      expect(record).toMatchObject({ host: b.nodeId, path: archive.location });
      expect(await readFile(path.join(backupsDir(b), archive.location))).toEqual(archive.bytes);
    }

    // On the source: the folder is set aside, the archives stay.
    expect(await exists(dir)).toBe(false);
    expect(await treeOf(leftDir(a, move._id.toString()))).toEqual(before);
    for (const archive of archives) {
      expect(await readFile(path.join(backupsDir(a), archive.location))).toEqual(archive.bytes);
    }
    expect(await noMoveFolders(b)).toEqual([]);

    const shown = await moves.moveView(id, OWNER);
    expect(shown).toMatchObject({
      state: "moved",
      left: { host: { id: a.nodeId, name: "node-a" }, backups: 2 },
      canConfirm: true,
      canRevert: true,
    });
    expect(shown?.left?.bytes).toBeGreaterThan(3 * 1024 * 1024);
    expect(
      await ProjectLogModel.findOne({ action: "SERVER_MOVED" }).lean(),
    ).toMatchObject({ details: { from: "node-a", to: "node-b", result: "moved" } });

    // Nothing on the source was removed before the confirmation.
    expect(a.calls.filter((c) => /remove|discard|withdraw/i.test(c))).toEqual([]);

    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
    expect(await exists(leftDir(a, move._id.toString()))).toBe(false);
    for (const archive of archives) {
      expect(await exists(path.join(backupsDir(a), archive.location))).toBe(false);
      // The target's copies are the server's backups now.
      expect(await readFile(path.join(backupsDir(b), archive.location))).toEqual(archive.bytes);
    }
    expect(await ProjectLogModel.findOne({ action: "SERVER_MOVE_SOURCE_DELETED" }).lean()).toMatchObject({
      details: { host: "node-a" },
    });
    expect(await moves.moveView(id, OWNER)).toBeNull();
  }, 60_000);

  it("from the panel's machine to a node, and back", async () => {
    const b = await nodeRunning("node-b");
    const { id, dir, archives } = await serverOn("local", { backups: 1 });
    const before = await treeOf(dir);

    await moves.requestMove(id, b.nodeId, OWNER);
    const out = await finished(id);
    expect(out.state).toBe("moved");
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(b.nodeId);
    expect(await treeOf(path.join(serversDir(b), `proj-${server.identifier}`))).toEqual(before);
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({
      host: b.nodeId,
      path: archives[0].location,
    });
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    expect(await exists(path.join(backupsDir("local"), archives[0].location))).toBe(false);

    await moves.requestMove(id, "local", OWNER);
    const home = await finished(id);
    expect(home.state).toBe("moved");
    const again = (await ServerModel.findById(id).lean())!;
    expect(again.host ?? null).toBeNull();
    expect(await treeOf(dir)).toEqual(before);
    const record = (await BackupModel.findById(archives[0].id).lean())!;
    expect(record.host ?? null).toBeNull();
    expect(record.path).toBe(path.join(backupsDir("local"), archives[0].location));
    expect(await readFile(record.path)).toEqual(archives[0].bytes);
  }, 60_000);
});

describe("moving a running server", () => {
  it("is down only while it is copied, and runs on the target afterwards", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { running: true });
    const before = await treeOf(dir);
    const onA = (await ServerModel.findById(id).lean())!.containerId!;

    await moves.requestMove(id, b.nodeId, OWNER, { warnSeconds: 0 });
    const move = await finished(id);
    expect(move.state).toBe("moved");
    expect(move.wasRunning).toBe(true);

    const server = (await ServerModel.findById(id).lean())!;
    expect(server.status).toBe("running");
    expect(server.host).toBe(b.nodeId);
    expect(b.fake.containers.get(server.containerId!)?.running).toBe(true);
    // Stopped the normal way on the source: its container is gone.
    expect(a.fake.containers.has(onA)).toBe(false);
    expect(await treeOf(leftDir(a, move._id.toString()))).toEqual(before);
  }, 60_000);

  it("that does not start on the target runs on the source again, with the last lines of the failed start", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    b.comesUp = false;
    const { id, dir, archives } = await serverOn(a, { running: true, backups: 1 });
    const before = await treeOf(dir);

    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("failed");
    expect(move.error).toMatch(/did not report running/);
    expect(move.logLines).toContain("Starting stand-in server");

    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(a.nodeId);
    expect(server.move).toBeFalsy();
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect(a.fake.containers.get((await ServerModel.findById(id).lean())!.containerId!)?.running).toBe(true);
    // Nothing of it is left on the target; the source was never touched.
    expect([...b.fake.containers.values()]).toEqual([]);
    expect(await exists(path.join(serversDir(b), `proj-${server.identifier}`))).toBe(false);
    expect(await noMoveFolders(b)).toEqual([]);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(false);
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    expect(await treeOf(dir)).toEqual(before);
    expect(await ProjectLogModel.findOne({ action: "SERVER_MOVED" }).lean()).toMatchObject({
      details: { result: "failed" },
    });
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Faults
// ---------------------------------------------------------------------------

describe("a move that fails before the switch", () => {
  it("after a cut connection during the copy leaves the server on the source, running", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { running: true });
    const before = await treeOf(dir);
    // The source's first piece never arrives, nor do its tries again.
    cutPieces = Array.from({ length: 10 }, () => ({ method: "PUT" as const, index: 0 }));

    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("failed");
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(a.nodeId);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect(await treeOf(dir)).toEqual(before);
    expect(await noMoveFolders(b)).toEqual([]);
    expect(await noMoveFolders(a)).toEqual([]);
  }, 60_000);

  it("when the target's disk is too small, before anything is copied", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      system: {
        ...host.system,
        capacity: async () => ({
          memory: { total: 8e9, free: 4e9 },
          cores: 4,
          disk: { data: { total: 1e9, free: 1024 }, backup: null },
        }),
      },
    }));
    const { id, dir } = await serverOn(a);
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("failed");
    expect(move.error).toMatch(/Not enough free disk/);
    expect(b.calls).not.toContain("receiveServer");
    expect(await treeOf(dir)).toEqual(before);
  }, 60_000);

  it("when the target's disk fills up during the copy: its partial copy is removed", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        receiveServer: async (moveId, stream, options) => {
          // Writes some of it, then the disk is full.
          await mkdir(path.join(serversDir(b), `.aethera-move-${moveId}`, "world"), { recursive: true });
          await stream.cancel();
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        },
      },
    }));
    const { id, dir } = await serverOn(a, { running: true });
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("failed");
    expect(await noMoveFolders(b)).toEqual([]);
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect(await treeOf(dir)).toEqual(before);
  }, 60_000);

  it("when the copy on the target differs: nothing on the source is touched", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        listReceived: async (moveId) => ({ ...(await host.transfer.listReceived(moveId)), digest: "0".repeat(64) }),
      },
    }));
    const { id, dir, archives } = await serverOn(a, { backups: 1 });
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("failed");
    expect(move.error).toMatch(/not the same as the source/);
    expect(await treeOf(dir)).toEqual(before);
    expect(await readFile(path.join(backupsDir(a), archives[0].location))).toEqual(archives[0].bytes);
    expect(await noMoveFolders(b)).toEqual([]);
    expect(a.calls.filter((c) => /remove|discard|withdraw|setAside/i.test(c))).toEqual([]);
    // And it cannot be confirmed into deleting anything.
    await expect(moves.confirmMove(id, OWNER)).rejects.toMatchObject({ statusCode: 409 });
    expect(await treeOf(dir)).toEqual(before);
  }, 60_000);
});

describe("a panel restart during a move", () => {
  it("in the copy: the move fails, the partial copy goes at the target's next contact, the server runs on the source", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { running: true });
    // More than one piece (8 MiB each) on the way.
    await writeFile(path.join(dir, "world", "big.dat"), new Uint8Array(12 * 1024 * 1024).fill(7));
    const before = await treeOf(dir);

    // The copy hangs at its second piece to the target...
    let hold: () => void = () => {};
    const held = new Promise<void>((resolve) => (hold = resolve));
    let reached = false;
    onPiece = async (method, index, nodeId) => {
      if (method === "GET" && index === 1 && nodeId === b.nodeId) {
        reached = true;
        await held;
      }
    };
    await moves.requestMove(id, b.nodeId, OWNER);
    await until(() => reached);
    const moveId = (await moveOf(id))!._id.toString();
    expect(await exists(stagingDir(b, moveId))).toBe(true);

    // ...the panel restarts, and the target is away when it comes back.
    await away(b);
    transfer.forgetTransfers();
    moves.forgetMoveDriver();
    await moves.settleMoves();
    const failed = (await moveOf(id))!;
    expect(failed.state).toBe("failed");
    expect(failed.pending).toContain("discardStaging");
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    expect(await treeOf(dir)).toEqual(before);

    // The target is back (the piece it asked for before it went away is answered now):
    // its partial copy is removed.
    onPiece = null;
    hold();
    await back(b);
    await moves.settleMoves();
    await until(async () => !(await exists(stagingDir(b, moveId))));
    expect((await moveOf(id))!.pending).toEqual([]);
  }, 60_000);

  it("after the switch: the move is carried on to its end", async () => {
    const a = await nodeRunning("node-a");
    let blockPlace = true;
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    let reached = false;
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        placeReceived: async (moveId, ref) => {
          if (blockPlace) {
            blockPlace = false;
            reached = true;
            await blocked;
          }
          return host.transfer.placeReceived(moveId, ref);
        },
      },
    }));
    const { id, dir } = await serverOn(a);
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    await until(() => reached);
    expect((await ServerModel.findById(id).lean())?.host).toBe(b.nodeId);

    moves.forgetMoveDriver();
    await moves.settleMoves();
    release();
    const move = await finished(id);
    expect(move.state).toBe("moved");
    const server = (await ServerModel.findById(id).lean())!;
    expect(await treeOf(path.join(serversDir(b), `proj-${server.identifier}`))).toEqual(before);
    expect(await treeOf(leftDir(a, move._id.toString()))).toEqual(before);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Confirm, go back, and who may
// ---------------------------------------------------------------------------

describe("after a move", () => {
  it("goes back to the state before it: the server on its source folder, the target's data kept until confirmed", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir, archives } = await serverOn(a, { running: true, backups: 1 });
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");

    await expect(moves.revertMove(id, OWNER, {})).rejects.toMatchObject({ statusCode: 400 });
    await moves.revertMove(id, OWNER, { understood: true });
    const reverted = await finished(id);
    expect(reverted.state).toBe("reverted");
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(a.nodeId);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect(await treeOf(dir)).toEqual(before);
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    // What the target had waits there.
    expect(await exists(leftDir(b, move._id.toString()))).toBe(true);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(true);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "reverted", left: { host: { id: b.nodeId } } });

    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    expect(await exists(leftDir(b, move._id.toString()))).toBe(false);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(false);
    // The source's archive is the record's: kept.
    expect(await readFile(path.join(backupsDir(a), archives[0].location))).toEqual(archives[0].bytes);
  }, 60_000);

  it("is confirmed only by the project's owner or admins as they are now, not by a starter who lost the right", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { ProjectModel } = await import("@/lib/db/models/project");
    const admin = new mongoose.Types.ObjectId().toString();
    const member = new mongoose.Types.ObjectId().toString();
    await ProjectModel.updateOne(
      { key: "proj" },
      { $set: { members: [{ userId: admin, role: "admin" }, { userId: member, role: "manager" }] } },
    );
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, admin);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    expect(await moves.moveView(id, member)).toMatchObject({ canConfirm: false, canRevert: false });
    await expect(moves.confirmMove(id, member)).rejects.toMatchObject({ statusCode: 403 });
    await expect(moves.revertMove(id, member, { understood: true })).rejects.toMatchObject({ statusCode: 403 });
    expect(await exists(leftDir(a, move._id.toString()))).toBe(true);

    // The admin who started it is a manager now: no longer theirs to decide.
    await ProjectModel.updateOne(
      { key: "proj" },
      { $set: { members: [{ userId: admin, role: "manager" }, { userId: member, role: "admin" }] } },
    );
    await expect(moves.confirmMove(id, admin)).rejects.toMatchObject({ statusCode: 403 });
    await expect(moves.revertMove(id, admin, { understood: true })).rejects.toMatchObject({ statusCode: 403 });
    expect(await exists(leftDir(a, move._id.toString()))).toBe(true);
    await moves.confirmMove(id, member);
    expect((await finished(id)).state).toBe("confirmed");
  }, 60_000);

  it("a member who is no admin cannot move, and no one onto a node closed to the project", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { ProjectModel } = await import("@/lib/db/models/project");
    const member = new mongoose.Types.ObjectId().toString();
    await ProjectModel.updateOne({ key: "proj" }, { $set: { members: [{ userId: member, role: "manager" }] } });
    const { id } = await serverOn(a);
    await expect(moves.requestMove(id, b.nodeId, member)).rejects.toMatchObject({ statusCode: 403 });
    await NodeModel.updateOne({ _id: b.nodeId }, { $set: { allowedProjects: ["other"] } });
    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 403, code: "NODE_NOT_OPEN" });
    expect(await moveOf(id)).toBeNull();
  }, 60_000);

  it("gets another port on the target when its own is taken there, and its own back when it goes back", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a, { running: true });
    const own = server.port;
    b.fake.listen(own);
    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ code: "PORT_IN_USE" });
    expect(await moveOf(id)).toBeNull();
    await expect(moves.requestMove(id, b.nodeId, OWNER, { port: "x" })).rejects.toMatchObject({ statusCode: 400 });

    const view = await moves.requestMove(id, b.nodeId, OWNER, { port: 27999 });
    expect(view.port).toBe(27999);
    // Kept for it on the target while it moves.
    const ports = await import("@/lib/services/port-check.service");
    expect(await ports.findPortUse({ ports: [27999], host: b.nodeId, quick: true })).toMatchObject({ by: "server" });
    expect((await finished(id)).state).toBe("moved");
    const moved = (await ServerModel.findById(id).lean())!;
    expect(moved.port).toBe(27999);
    expect(b.fake.containers.get(moved.containerId!)?.ports).toContain(27999);

    // Going back: the port it had on its source, if that is still free there.
    a.fake.listen(own);
    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({ code: "PORT_IN_USE" });
    expect((await moveOf(id))?.state).toBe("moved");
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);

  it("goes back to its own port when it goes back from another one", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27997 });
    expect((await finished(id)).state).toBe("moved");
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    const back = (await ServerModel.findById(id).lean())!;
    expect(back).toMatchObject({ host: a.nodeId, port: server.port });
  }, 60_000);

  it("that fails to start on another port gets its own port back on the source", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    b.comesUp = false;
    const { id, server } = await serverOn(a, { running: true });
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27998 });
    expect((await finished(id)).state).toBe("failed");
    const back = (await ServerModel.findById(id).lean())!;
    expect(back.host).toBe(a.nodeId);
    expect(back.port).toBe(server.port);
    expect(back.move).toBeFalsy();
  }, 60_000);

  it("a second move waits until the first is confirmed", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await expect(moves.requestMove(id, a.nodeId, OWNER)).rejects.toMatchObject({ code: "MOVE_PENDING" });
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Empty a host
// ---------------------------------------------------------------------------

describe("emptying a host", () => {
  async function runOf(from: string) {
    return until(async () => {
      const run = await HostEmptyRunModel.findOne({ from }).sort({ createdAt: -1 }).lean();
      return run && !["running", "stopping", "confirming"].includes(run.state) ? run : null;
    }, 30_000);
  }

  it("moves its servers one after another; skipped and failed ones do not stop it; one confirmation at the end", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const first = await serverOn(a, { running: true, backups: 1 });
    // Its port is taken on the target.
    const blocked = await serverOn(a);
    b.fake.listen(blocked.server.port);
    // Its project may not use the target.
    const closed = await serverOn(a, { projectKey: "other" });
    await NodeModel.updateOne({ _id: b.nodeId }, { $set: { allowedProjects: ["proj"] } });
    const last = await serverOn(a);
    // A backup of a server that was deleted.
    const gone = await serverOn(a, { backups: 1 });
    await ServerModel.deleteOne({ _id: gone.id });

    // The moves go one after another: never two at once.
    let at = 0;
    let most = 0;
    const counting = setInterval(() => {
      void ServerMoveModel.countDocuments({ state: "moving" }).then((n) => {
        at = n;
        most = Math.max(most, at);
      });
    }, 5);
    try {
      await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
      const run = await runOf(a.nodeId);
      expect(run.state).toBe("done");
    } finally {
      clearInterval(counting);
    }
    expect(most).toBeLessThanOrEqual(1);

    const view = (await empty.emptyRunView(a.nodeId))!;
    const state = Object.fromEntries(view.items.map((i) => [i.name, i.state]));
    expect(state).toMatchObject({
      [first.server.name]: "moved",
      [blocked.server.name]: "skipped",
      [closed.server.name]: "skipped",
      [last.server.name]: "moved",
      [`${gone.server.name} (backup-0.tar.gz)`]: "moved",
    });
    expect(view.items.find((i) => i.name === blocked.server.name)?.reason).toMatch(/Port .* taken/);
    expect(view.canConfirm).toBe(true);
    expect((await ServerModel.findById(first.id).lean())?.status).toBe("running");
    expect(await BackupModel.findById(gone.archives[0].id).lean()).toMatchObject({ host: b.nodeId });
    expect(await ProjectLogModel.findOne({ action: "HOST_EMPTIED" }).lean()).toMatchObject({
      projectKey: "_nodes",
      details: { moved: 3, skipped: 2, failed: 0 },
    });

    // Nothing on the source is gone yet: three moves and the run's archive wait.
    expect(await moves.movesAwaitingConfirmation()).toBe(3);
    expect(await exists(path.join(backupsDir(a), gone.archives[0].location))).toBe(true);
    expect(a.calls.filter((c) => /remove/i.test(c))).toEqual([]);

    await empty.confirmHostEmptying(a.nodeId, OWNER);
    const confirmed = await runOf(a.nodeId);
    expect(confirmed.state).toBe("confirmed");
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
    expect(await exists(path.join(backupsDir(a), gone.archives[0].location))).toBe(false);
    expect(await exists(path.join(backupsDir(a), first.archives[0].location))).toBe(false);
    // What stays: the servers that were not moved, and the folder the deleted server left (no run's business).
    expect((await readdir(serversDir(a))).sort()).toEqual(
      [`proj-${blocked.server.identifier}`, `other-${closed.server.identifier}`, `proj-${gone.server.identifier}`].sort(),
    );
  }, 120_000);

  it("goes on when the target goes away between two servers", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a);
    const two = await serverOn(a);
    const three = await serverOn(a);
    // The target goes away once the first server is on it.
    let gone = false;
    const watch = setInterval(() => {
      void ServerMoveModel.findOne({ serverId: one.id, state: "moved" }).then(async (m) => {
        if (m && !gone) {
          gone = true;
          await away(b);
        }
      });
    }, 5);
    try {
      await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
      const run = await runOf(a.nodeId);
      expect(run.state).toBe("done");
    } finally {
      clearInterval(watch);
    }
    const view = (await empty.emptyRunView(a.nodeId))!;
    expect(view.items.map((i) => i.state)).toEqual(["moved", "failed", "failed"]);
    expect((await ServerModel.findById(two.id).lean())?.host).toBe(a.nodeId);
    expect((await ServerModel.findById(three.id).lean())?.host).toBe(a.nodeId);
  }, 120_000);

  /** Holds the first piece the target asks for, until the returned function is called. */
  function holdFirstPiece(target: Running) {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const state = { reached: false };
    onPiece = async (method, _index, nodeId) => {
      if (method === "GET" && nodeId === target.nodeId && !state.reached) {
        state.reached = true;
        await held;
      }
    };
    return { state, release };
  }

  it("stops after the server it moves now", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a);
    const two = await serverOn(a);
    const piece = holdFirstPiece(b);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(() => piece.state.reached);
    expect((await empty.stopHostEmptying(a.nodeId)).state).toBe("stopping");
    // Only one run of a host at a time.
    await expect(empty.startHostEmptying(a.nodeId, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 409 });
    piece.release();
    const run = await runOf(a.nodeId);
    expect(run.state).toBe("stopped");
    expect(run.items.map((i) => i.state)).toEqual(["moved", "waiting"]);
    expect((await ServerModel.findById(one.id).lean())?.host).toBe(b.nodeId);
    expect((await ServerModel.findById(two.id).lean())?.host).toBe(a.nodeId);
    expect((await empty.emptyRunView(a.nodeId))?.canConfirm).toBe(true);
  }, 120_000);

  it("is interrupted by a restart of the panel: the server it moved stays on its source", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a, { running: true });
    const dir = one.dir;
    await serverOn(a);
    const before = await treeOf(dir);
    const piece = holdFirstPiece(b);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(() => piece.state.reached);

    // The panel restarts: what it did is forgotten.
    transfer.forgetTransfers();
    moves.forgetMoveDriver();
    empty.forgetRunDriver();
    await empty.settleRuns();
    await moves.settleMoves();
    piece.release();
    onPiece = null;

    const run = (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())!;
    expect(run.state).toBe("interrupted");
    expect(run.items.map((i) => i.state)).toEqual(["failed", "waiting"]);
    expect(run.items[0].reason).toMatch(/restarted/);
    expect((await moveOf(one.id))?.state).toBe("failed");
    expect((await ServerModel.findById(one.id).lean())?.host).toBe(a.nodeId);
    await until(async () => (await ServerModel.findById(one.id).lean())?.status === "running");
    expect(await treeOf(dir)).toEqual(before);
    await until(async () => (await noMoveFolders(b)).length === 0);
    expect(await ProjectLogModel.findOne({ action: "HOST_EMPTIED" }).lean()).toMatchObject({
      details: { state: "interrupted", moved: 0, failed: 1 },
    });
  }, 120_000);

  it("needs both hosts reachable", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await away(b);
    await expect(empty.startHostEmptying(a.nodeId, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 503 });
    await expect(empty.startHostEmptying(a.nodeId, a.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 400 });
  }, 60_000);
});
