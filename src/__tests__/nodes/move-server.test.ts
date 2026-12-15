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
import type { FolderListing, Host } from "@/host/types";
import { fakeHost } from "./harness/fake-host";
import { nodeMaker } from "./maker";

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
let sync: typeof import("@/lib/routing/routes-sync");
let serverRouting: typeof import("@/lib/routing/server-routing.service");
let domains: typeof import("@/lib/routing/routing.service");
let runnerSupport: typeof import("@/lib/nodes/runner-support");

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
  sync = await import("@/lib/routing/routes-sync");
  serverRouting = await import("@/lib/routing/server-routing.service");
  domains = await import("@/lib/routing/routing.service");
  runnerSupport = await import("@/lib/nodes/runner-support");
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
    // Its router is in memory: what it was told is in r.fake.routing.applied.
    routing: r.fake.host.routing,
  };
  return tamper(guardHost(host));
}

async function nodeRunning(name: string, tamper: (host: Host) => Host = (h) => h): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker());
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
  await (await import("@/lib/db/models/route-hold")).RouteHoldModel.deleteMany({});
  await (await import("@/lib/db/models/system-settings")).SystemSettingsModel.updateOne(
    { key: "system" },
    { $unset: { routeQuota: 1, routeHoldHours: 1 } },
  );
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

/** The marker a move puts into the server's folder before it lists it (it goes with the copy). */
const MARKER = ".aethera-move";

/**
 * Every file and folder under `dir` with its content's SHA-256: what "the
 * same files" means here. The move's marker is left out: it is the move's,
 * not the server's (markerOf reads it).
 */
async function treeOf(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string, rel: string) => {
    for (const entry of (await readdir(at, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!rel && entry.name === MARKER) continue;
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

/** The move a folder's marker names, or null without one. */
async function markerOf(dir: string): Promise<string | null> {
  try {
    return (JSON.parse(await readFile(path.join(dir, MARKER), "utf-8")) as { move: string }).move;
  } catch {
    return null;
  }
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
    // What removes anything on the panel's own machine, as the nodes' calls are recorded.
    const local = hosts.getLocalHost();
    const removals = [
      vi.spyOn(local.transfer, "removeAside"),
      vi.spyOn(local.transfer, "discardReceived"),
      vi.spyOn(local.transfer, "withdrawPlaced"),
      vi.spyOn(local.backups, "remove"),
    ];
    const removed = () => removals.reduce((n, spy) => n + spy.mock.calls.length, 0);

    await moves.requestMove(id, b.nodeId, OWNER);
    const out = await finished(id);
    expect(out.state).toBe("moved");
    // Nothing on the panel's machine is removed before the confirmation.
    expect(removed()).toBe(0);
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
    expect(removals[0].mock.calls).toEqual([[out._id.toString()]]);
    for (const spy of removals) spy.mockRestore();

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

  it("is not started again over the port 25565 its source's router has now, and says to give it another port or a name (#93)", async () => {
    const servers = await import("@/lib/services/server.service");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    b.comesUp = false;
    // It had 25565 on node-a when node-a got its players' domain: the router waited for the port.
    const { id, dir } = await serverOn(a);
    await ServerModel.updateOne({ _id: id }, { $set: { port: 25565 }, $unset: { portKeys: 1 } });
    await servers.startServer(id, OWNER);
    await withDomain(a, "a.example.com");
    const before = await treeOf(dir);

    // It left node-a, whose router took 25565 then; the move fails past the switch.
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move).toMatchObject({ state: "failed", errorCode: "MOVE_NOT_READY", notRestarted: true, notRestartedCode: "ROUTER_PORT" });
    expect(move.error).toMatch(/router/);
    expect(move.pending).toEqual([]);

    // Back on node-a with its folder as it was, not started over the router's port.
    const server = (await ServerModel.findById(id).lean())!;
    expect(server).toMatchObject({ host: a.nodeId, port: 25565, status: "stopped" });
    expect(server.move).toBeFalsy();
    expect([...a.fake.containers.values()].filter((c) => c.running)).toEqual([]);
    expect([...b.fake.containers.values()]).toEqual([]);
    expect(await treeOf(dir)).toEqual(before);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ notRestarted: true, notRestartedCode: "ROUTER_PORT" });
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

    expect(move.errorCode).toBe("MOVE_NOT_READY");
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(a.nodeId);
    expect(server.move).toBeFalsy();
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect(a.fake.containers.get((await ServerModel.findById(id).lean())!.containerId!)?.running).toBe(true);
    // No container of it is left on the target, and the source was never touched.
    expect([...b.fake.containers.values()]).toEqual([]);
    expect(await exists(path.join(serversDir(b), `proj-${server.identifier}`))).toBe(false);
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    expect(await treeOf(dir)).toEqual(before);
    expect(await ProjectLogModel.findOne({ action: "SERVER_MOVED" }).lean()).toMatchObject({
      details: { result: "failed" },
    });
    // It ran on the target: what it has there is set aside, as going back by
    // hand does, and waits for the confirmation with the archive copies.
    expect(await noMoveFolders(b)).toEqual([`.aethera-left-${move._id.toString()}`]);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(true);
    expect(await moves.moveView(id, OWNER)).toMatchObject({
      state: "failed",
      errorCode: "MOVE_NOT_READY",
      left: { host: { id: b.nodeId }, backups: 1 },
      canConfirm: true,
      canRevert: false,
    });
    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ code: "MOVE_PENDING" });
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    expect(await noMoveFolders(b)).toEqual([]);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(false);
    expect(await readFile(path.join(backupsDir(a), archives[0].location))).toEqual(archives[0].bytes);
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

  it("whose end could not be written is ended by the settling, never driven on to the target (#114 2)", async () => {
    const verify = flaky("listReceived");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", verify.tamper);
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    // The write of its end fails once (the database away for a moment), after
    // the failure started the server on its source again.
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let thrown = false;
    const spy = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { state?: string } } | undefined)?.$set;
      if (!thrown && set?.state === "failed") {
        thrown = true;
        return Promise.reject(new Error("connection reset by the database"));
      }
      return real(...args);
    }) as never);
    let move;
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      await until(() => thrown);
      // The copy's check would pass now: a move driven on would switch to the target.
      verify.state.failing = false;
      move = await finished(id);
    } finally {
      spy.mockRestore();
    }
    // Ended with the reason its failure wrote, not as cut by a restart.
    expect(move).toMatchObject({ state: "failed", errorCode: "MOVE_FAILED", notRestarted: false });
    expect(move.error).toMatch(/Input\/output error/);
    const after = (await ServerModel.findById(id).lean())!;
    expect(after.host).toBe(a.nodeId);
    expect(after.move).toBeFalsy();
    expect(after.portKeys).toEqual([`${a.nodeId}:${server.port}/tcp`]);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    // Started once on its source, never on the target.
    expect([...a.fake.containers.values()].filter((c) => c.running)).toHaveLength(1);
    expect([...b.fake.containers.values()]).toEqual([]);
    expect(b.calls).not.toContain("placeReceived");
    expect(await noMoveFolders(b)).toEqual([]);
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
    expect(move.errorCode).toBe("NOT_ENOUGH_DISK");
    expect(move.errorParams).toMatchObject({ gib: expect.any(Number) });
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
    expect(move.errorCode).toBe("MOVE_VERIFY_FAILED");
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

    // A pass of the settling that found the target away has not ended yet when
    // the target is back: it waits at its last look at what is owed.
    const passing = gate();
    let heldPass = false;
    const moveExists = ServerMoveModel.exists.bind(ServerMoveModel);
    const spy = vi.spyOn(ServerMoveModel, "exists").mockImplementation(((...args: Parameters<typeof moveExists>) => {
      const filter = (args[0] ?? {}) as unknown as Record<string, unknown>;
      if (!heldPass && Object.keys(filter).join() === "pending") {
        heldPass = true;
        return passing.pass().then(() => moveExists(...args));
      }
      return moveExists(...args);
    }) as never);
    void moves.settleMoves();
    await passing.reached;

    // The target is back (the piece it asked for before it went away is answered now):
    // the pass asked for now removes its partial copy, not the timer's next round.
    onPiece = null;
    hold();
    await back(b);
    const asked = moves.settleMoves();
    passing.open();
    try {
      await asked;
    } finally {
      spy.mockRestore();
    }
    expect((await moveOf(id))!.pending).toEqual([]);
    expect(await exists(stagingDir(b, moveId))).toBe(false);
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

  it("never takes a port of the CloudNet node on the panel's machine, moved alone or with the whole host", async () => {
    const a = await nodeRunning("node-a");
    // A servers runner beside the panel and its CloudNet node.
    const b = await nodeRunning("node-b");
    await NodeModel.create({
      name: "lobby",
      role: "cloudnet",
      network: new mongoose.Types.ObjectId(),
      state: "active",
      createdBy: OWNER,
      local: {
        // As the panel would mark it here; where no Docker says its id, every mark counts.
        engine: (await hosts.panelEngineId()) ?? "unknown",
        hosts: ["local", b.nodeId],
        proxyPort: 44950,
        servicePorts: [44955, 45954],
        memoryMaxMb: 4096,
        at: new Date(),
      },
    });
    const { id } = await serverOn(a, { running: true });
    for (const port of [44960, 44950]) {
      await expect(moves.requestMove(id, b.nodeId, OWNER, { port })).rejects.toMatchObject({ code: "PORT_IN_USE" });
    }
    expect(await moveOf(id)).toBeNull();

    await ServerModel.updateOne({ _id: id }, { $set: { port: 44960, portKeys: [`${a.nodeId}:44960/tcp`] } });
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    const run = await until(() => HostEmptyRunModel.findOne({ from: a.nodeId, state: { $nin: ["running", "stopping"] } }).lean());
    expect(run.items).toEqual([expect.objectContaining({ state: "skipped", reasonCode: "PORT_IN_USE" })]);
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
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

  it("goes back with another port when its own is taken on the source now (#93)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a, { running: true });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    a.fake.listen(server.port);
    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({ code: "PORT_IN_USE" });
    await expect(moves.revertMove(id, OWNER, { understood: true, port: 70000 })).rejects.toMatchObject({ statusCode: 400 });
    await NodeModel.updateOne({ _id: a.nodeId }, { $set: { address: "203.0.113.5" } });

    await moves.revertMove(id, OWNER, { understood: true, port: 27989 });
    expect((await finished(id)).state).toBe("reverted");
    const back = (await ServerModel.findById(id).lean())!;
    expect(back).toMatchObject({ host: a.nodeId, port: 27989, status: "running" });
    expect(a.fake.containers.get(back.containerId!)?.ports).toContain(27989);
    expect(back.portKeys).toEqual([`${a.nodeId}:27989/tcp`]);
    // What players type after it is the new port, in the audit log as on the source.
    const logged = await until(
      async () =>
        (await ProjectLogModel.findOne({ action: "SERVER_MOVED", "details.serverId": id, "details.result": "reverted" }).lean())
          ?.details,
    );
    expect(logged).toMatchObject({ addressAfter: "203.0.113.5:27989" });
  }, 60_000);

  it("does not go back onto its own RCON port (#93)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await ServerModel.updateOne({ _id: id }, { $set: { rconPort: server.port + 5000 } });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");

    await expect(
      moves.revertMove(id, OWNER, { understood: true, port: server.port + 5000 }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/RCON port/) });
    expect((await moveOf(id))?.state).toBe("moved");
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);

  it("does not go back onto its own RCON port either when the move remembers that port (#93, N2)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    // The RCON port was set to the port the server had on the source since the move.
    await ServerModel.updateOne({ _id: id }, { $set: { rconPort: server.port } });

    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/RCON port/),
    });
    expect((await moveOf(id))?.state).toBe("moved");
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);

  it("is started again on going back although a list of left-out ports of an earlier going back is left (#114 1a, N1)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { running: true });
    await moves.requestMove(id, b.nodeId, OWNER);
    const moved = await finished(id);
    expect(moved.state).toBe("moved");
    await ServerMoveModel.updateOne({ _id: moved._id }, { $set: { portsLeftOut: [`${a.nodeId}:1/tcp`] } });

    await moves.revertMove(id, OWNER, { understood: true });
    const reverted = await finished(id);
    expect(reverted).toMatchObject({ state: "reverted" });
    expect(reverted.errorCode).toBeUndefined();
    expect(reverted.portsLeftOut ?? []).toEqual([]);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
  }, 60_000);

  it("takes no port of its own for going back by name", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    const { id } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27988 });
    expect((await finished(id)).state).toBe("moved");
    await expect(moves.revertMove(id, OWNER, { understood: true, port: 27987 })).rejects.toMatchObject({ statusCode: 400 });
    expect((await moveOf(id))?.state).toBe("moved");
    expect((await moves.moveView(id, OWNER))?.backByName).toBe(true);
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
// One port, two requests
// ---------------------------------------------------------------------------

describe("a move and a create that want one port of a host at the same moment, in two panel processes", () => {
  /** Another panel process shares no lock with this one: it goes on while this one holds the host's. */
  const anotherProcess = () =>
    (globalThis as { __aetheraServerNameLocks?: Map<string, Promise<unknown>> }).__aetheraServerNameLocks?.clear();

  /** The first check of a port on `r` waits at the gate; every later one answers at once. */
  function holdFirstCheck(r: Running) {
    const held = gate();
    const check = r.fake.host.ports.check;
    let first = true;
    r.fake.host.ports.check = async (port, options) => {
      if (first) {
        first = false;
        await held.pass();
      }
      return check(port, options);
    };
    return held;
  }

  const newServer = (r: Running, port: number) =>
    ({
      name: "Newcomer",
      identifier: `new${++counter}`,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port,
      memory: 1024,
      host: r.nodeId,
    }) as never;

  it("the move marks first: the create is refused, and the move goes on", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    const servers = await import("@/lib/services/server.service");
    const held = holdFirstCheck(b);
    const creating = servers.createServer("proj", newServer(b, server.port), OWNER).then(
      () => null,
      (err: unknown) => err,
    );
    await held.reached;

    anotherProcess();
    await moves.requestMove(id, b.nodeId, OWNER);
    held.open();

    expect(await creating).toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
    expect((await finished(id)).state).toBe("moved");
    expect(await ServerModel.countDocuments({ host: b.nodeId, port: server.port })).toBe(1);
    expect((await ServerModel.findById(id).lean())?.portKeys).toEqual([`${b.nodeId}:${server.port}/tcp`]);
  }, 60_000);

  it("the create writes first: the move is refused, and nothing of it is left", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    const servers = await import("@/lib/services/server.service");
    const held = holdFirstCheck(b);
    const moving = moves.requestMove(id, b.nodeId, OWNER).then(
      () => null,
      (err: unknown) => err,
    );
    await held.reached;

    anotherProcess();
    await servers.createServer("proj", newServer(b, server.port), OWNER);
    held.open();

    expect(await moving).toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
    expect(await moveOf(id)).toBeNull();
    const after = (await ServerModel.findById(id).lean())!;
    expect(after.move).toBeFalsy();
    expect(after.host).toBe(a.nodeId);
    expect(after.portKeys ?? []).not.toContain(`${b.nodeId}:${server.port}/tcp`);
  }, 60_000);
});

describe("the ports of a server while it moves", () => {
  it("stay its own on the source after the switch: a failed start brings it back to them", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    b.comesUp = false;
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const ports = await import("@/lib/services/port-check.service");

    // Its start on the target waits until the ports were asked about.
    const starting = gate();
    const deploy = b.fake.host.containers.deploy;
    b.fake.host.containers.deploy = async (...args: Parameters<typeof deploy>) => {
      await starting.pass();
      return deploy(...args);
    };

    await moves.requestMove(id, b.nodeId, OWNER);
    // Switched to the target, where it is to start now.
    await starting.reached;
    expect((await ServerModel.findById(id).lean())?.host).toBe(b.nodeId);
    expect(await ports.findPortUse({ ports: [server.port], host: a.nodeId, quick: true })).toMatchObject({
      by: "server",
    });
    expect(await ports.findPortUse({ ports: [server.port], host: b.nodeId, quick: true })).toMatchObject({
      by: "server",
    });
    starting.open();

    // It does not come up there, and goes back.
    expect((await finished(id)).state).toBe("failed");
    const back = (await ServerModel.findById(id).lean())!;
    expect(back.host).toBe(a.nodeId);
    expect(back.portKeys).toEqual([`${a.nodeId}:${server.port}/tcp`]);
    expect(await ports.findPortUse({ ports: [server.port], host: b.nodeId, quick: true })).toBeNull();
  }, 60_000);

  it("of the host it left are free before the move reads as ended, while its mark is still on", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    // The mark's own end waits at the gate: what is seen is what the move wrote before it.
    const unmarking = gate();
    const updateOne = ServerModel.updateOne.bind(ServerModel);
    const spy = vi.spyOn(ServerModel, "updateOne").mockImplementation(((...args: Parameters<typeof updateOne>) => {
      const update = args[1] as unknown;
      if (Array.isArray(update) && update.some((stage) => "$unset" in stage)) {
        return unmarking.pass().then(() => updateOne(...args));
      }
      return updateOne(...args);
    }) as never);

    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      expect((await finished(id)).state).toBe("moved");
      await unmarking.reached;

      const record = (await ServerModel.findById(id).lean())!;
      expect(record.move).toBeTruthy();
      expect(record.portKeys).toEqual([`${b.nodeId}:${server.port}/tcp`]);
    } finally {
      unmarking.open();
      await until(async () => !(await ServerModel.findById(id).lean())?.move);
      spy.mockRestore();
    }
  }, 60_000);

  it("does not keep a confirmation given while the move's driver still ends the move waiting", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    // The driver's last look at the move, the one that finds it ended, waits
    // at the gate with what it read: a confirmation comes in meanwhile. Only
    // a look at the whole move is the driver's: the settling's look at a
    // marked server's move asks for a few fields, and holding that one would
    // let the test pass without the driver's chain (drive).
    const lastLook = gate();
    let held = false;
    const findById = ServerMoveModel.findById.bind(ServerMoveModel);
    const spy = vi.spyOn(ServerMoveModel, "findById").mockImplementation(((...args: Parameters<typeof findById>) => {
      const query = findById(...args);
      const exec = query.exec.bind(query);
      (query as unknown as { then: unknown }).then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        exec()
          .then(async (doc) => {
            const fields = query.projection() as Record<string, unknown> | undefined | null;
            const whole = !fields || Object.keys(fields).length === 0;
            if (!held && whole && (doc as { state?: string } | null)?.state === "moved") {
              held = true;
              await lastLook.pass();
            }
            return doc;
          })
          .then(resolve, reject);
      return query;
    }) as never);

    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      await lastLook.reached;
      await moves.confirmMove(id, OWNER);
    } finally {
      lastLook.open();
      spy.mockRestore();
    }

    expect((await finished(id)).state).toBe("confirmed");
  }, 60_000);

  /**
   * The mark's own end (unmark) waits at a gate: what is seen meanwhile is what
   * the move wrote before it. `release` lets it through and puts the spy away.
   */
  function holdUnmark() {
    const unmarking = gate();
    const updateOne = ServerModel.updateOne.bind(ServerModel);
    const spy = vi.spyOn(ServerModel, "updateOne").mockImplementation(((...args: Parameters<typeof updateOne>) => {
      const update = args[1] as unknown;
      if (Array.isArray(update) && update.some((stage) => "$unset" in stage)) {
        return unmarking.pass().then(() => updateOne(...args));
      }
      return updateOne(...args);
    }) as never);
    return {
      reached: unmarking.reached,
      release: async (id: string) => {
        unmarking.open();
        await until(async () => !(await ServerModel.findById(id).lean())?.move);
        spy.mockRestore();
      },
    };
  }

  /** Once the move reads as ended and its mark still waits to go: the mark is on, and the keys are `keys`. */
  async function endedWithKeys(id: string, held: ReturnType<typeof holdUnmark>, keys: string[]) {
    await held.reached;
    const record = (await ServerModel.findById(id).lean())!;
    expect(record.move).toBeTruthy();
    expect([...(record.portKeys ?? [])].sort()).toEqual([...keys].sort());
  }

  it("of the host it left are free before a move that failed after the switch reads as ended", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    b.comesUp = false;
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const held = holdUnmark();
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      expect((await finished(id)).state).toBe("failed");
      await endedWithKeys(id, held, [`${a.nodeId}:${server.port}/tcp`]);
    } finally {
      await held.release(id);
    }
  }, 60_000);

  it("of the target are free before a going back reads as ended", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27995 });
    expect((await finished(id)).state).toBe("moved");
    const held = holdUnmark();
    try {
      await moves.revertMove(id, OWNER, { understood: true });
      expect((await finished(id)).state).toBe("reverted");
      await endedWithKeys(id, held, [`${a.nodeId}:${server.port}/tcp`]);
    } finally {
      await held.release(id);
    }
  }, 60_000);

  it("on the target are free before a move that failed before the switch reads as ended", async () => {
    const verify = flaky("listReceived");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", verify.tamper);
    const { id, server } = await serverOn(a);
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const held = holdUnmark();
    try {
      await moves.requestMove(id, b.nodeId, OWNER, { port: 27994 });
      expect((await finished(id)).state).toBe("failed");
      await endedWithKeys(id, held, [`${a.nodeId}:${server.port}/tcp`]);
    } finally {
      await held.release(id);
    }
  }, 60_000);

  it("of the source are free before a going back an admin gave up reads as ended", async () => {
    const restore = flaky("restoreAside");
    const a = await nodeRunning("node-a", restore.tamper);
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27993 });
    expect((await finished(id)).state).toBe("moved");
    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && !!now.error;
    });
    const admin = await nodesAdmin();
    const held = holdUnmark();
    let givingUp: Promise<unknown> = Promise.resolve();
    try {
      givingUp = moves.giveUpMove(id, admin);
      await endedWithKeys(id, held, [`${b.nodeId}:27993/tcp`]);
      expect((await moveOf(id))?.state).toBe("moved");
    } finally {
      await held.release(id);
    }
    await givingUp;
  }, 60_000);

  it("of the source are reserved again in the write that sends it back, after an end that was not written (#114 1a)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    // The end's write fails once, and the target is revoked meanwhile: the
    // move goes back to its source after the keys there were given free.
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let thrown = false;
    const spy = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { state?: string } } | undefined)?.$set;
      if (!thrown && set?.state === "moved") {
        thrown = true;
        return nodes.revokeNode(b.nodeId, OWNER).then(() => Promise.reject(new Error("connection reset by the database")));
      }
      return real(...args);
    }) as never);
    const held = holdUnmark();
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      expect(await finished(id)).toMatchObject({ state: "failed", errorCode: "TARGET_REVOKED" });
      expect(thrown).toBe(true);
      expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
      await endedWithKeys(id, held, [`${a.nodeId}:${server.port}/tcp`]);
    } finally {
      spy.mockRestore();
      await held.release(id);
    }
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
  }, 60_000);

  it("of the source that another server reserved meanwhile: it goes back without them and is not started on them (#114 1a, M4)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const key = `${a.nodeId}:${server.port}/tcp`;
    let other = "";
    // The end's write fails once; meanwhile the target is revoked and another
    // server reserves the port the move gave free on the source.
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let thrown = false;
    const spy = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { state?: string } } | undefined)?.$set;
      if (!thrown && set?.state === "moved") {
        thrown = true;
        return nodes
          .revokeNode(b.nodeId, OWNER)
          .then(() => serverOn(a))
          .then(async (made) => {
            other = made.id;
            await ServerModel.updateOne({ _id: made.id }, { $set: { port: server.port, portKeys: [key] } });
          })
          .then(() => Promise.reject(new Error("connection reset by the database")));
      }
      return real(...args);
    }) as never);
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      expect(await finished(id)).toMatchObject({
        state: "failed",
        errorCode: "TARGET_REVOKED",
        notRestarted: true,
        notRestartedCode: "PORT_TAKEN",
        portsLeftOut: [key],
      });
    } finally {
      spy.mockRestore();
    }
    const back = (await ServerModel.findById(id).lean())!;
    expect(back.host).toBe(a.nodeId);
    expect(back.portKeys ?? []).not.toContain(key);
    expect((await ServerModel.findById(other).lean())?.portKeys).toEqual([key]);
    // Not started on a port that is another's: it stays stopped, its folder back in place.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await ServerModel.findById(id).lean())?.status).toBe("stopped");
    expect([...a.fake.containers.values()].some((c) => c.running && c.ports.includes(server.port))).toBe(false);
  }, 60_000);

  it("of the source that another server reserved: not started on them either when the note of it was lost (#114 1a, N1)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const key = `${a.nodeId}:${server.port}/tcp`;
    let other = "";
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let thrown = false;
    const spy = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const update = args[1] as { $set?: Record<string, unknown> } | undefined;
      // The write that notes the left-out keys is lost.
      if (update?.$set && "portsLeftOut" in update.$set) {
        const { portsLeftOut: _lost, ...rest } = update.$set;
        void _lost;
        return real(args[0], { ...update, $set: rest }, ...args.slice(2));
      }
      if (!thrown && update?.$set?.state === "moved") {
        thrown = true;
        return nodes
          .revokeNode(b.nodeId, OWNER)
          .then(() => serverOn(a))
          .then(async (made) => {
            other = made.id;
            await ServerModel.updateOne({ _id: made.id }, { $set: { port: server.port, portKeys: [key] } });
          })
          .then(() => Promise.reject(new Error("connection reset by the database")));
      }
      return real(...args);
    }) as never);
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      expect(await finished(id)).toMatchObject({ state: "failed", notRestarted: true, notRestartedCode: "PORT_TAKEN" });
    } finally {
      spy.mockRestore();
    }
    expect((await moveOf(id))?.portsLeftOut ?? []).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await ServerModel.findById(id).lean())?.status).toBe("stopped");
    expect([...a.fake.containers.values()].some((c) => c.running && c.ports.includes(server.port))).toBe(false);
    expect((await ServerModel.findById(other).lean())?.portKeys).toEqual([key]);
    // Run again from the record that lost the note (the settling's retry): the port is looked at now, not remembered.
    const { restartOnSource } = await import("@/lib/services/server-move/cleanup");
    const again = (await moveOf(id))!;
    expect(again.portsLeftOut ?? []).toEqual([]);
    expect(await restartOnSource(again)).toMatchObject({ owed: false, code: "PORT_TAKEN" });
    expect((await ServerModel.findById(id).lean())?.status).toBe("stopped");
  }, 60_000);

  it("on the target are reserved in the write that switches it there, also when they were given free before (#114 1b)", async () => {
    const verifying = gate();
    const placing = gate();
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) =>
      waitsAt("placeReceived", placing)(waitsAt("listReceived", verifying)(host)),
    );
    const { id, server } = await serverOn(a);
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const there = `${b.nodeId}:${server.port}/tcp`;

    await moves.requestMove(id, b.nodeId, OWNER);
    await verifying.reached;
    // Given free as for an end (settleKeys), before the switch.
    await ServerModel.updateOne({ _id: id }, { $pull: { portKeys: there } });
    verifying.open();
    await placing.reached;
    expect((await ServerModel.findById(id).lean())?.host).toBe(b.nodeId);
    expect((await ServerModel.findById(id).lean())?.portKeys).toContain(there);
    placing.open();
    expect((await finished(id)).state).toBe("moved");
  }, 60_000);

  it("on the target are another's when one took them meanwhile: the move fails before the switch (#114 1b)", async () => {
    const verifying = gate();
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", waitsAt("listReceived", verifying));
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();
    const there = `${b.nodeId}:${server.port}/tcp`;

    await moves.requestMove(id, b.nodeId, OWNER);
    await verifying.reached;
    await ServerModel.updateOne({ _id: id }, { $pull: { portKeys: there } });
    // Another server reserves it then.
    const other = await serverOn(b);
    await ServerModel.updateOne({ _id: other.id }, { $set: { port: server.port, portKeys: [there] } });
    verifying.open();

    expect(await finished(id)).toMatchObject({ state: "failed", step: "switching", errorCode: "PORT_IN_USE" });
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect((await ServerModel.findById(other.id).lean())?.portKeys).toEqual([there]);
  }, 60_000);

  it("on the target stay while removing its container there is owed, and go once it is removed (#114 3)", async () => {
    const removal = { failing: true };
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      containers: {
        ...host.containers,
        remove: async (...args: Parameters<Host["containers"]["remove"]>) => {
          if (removal.failing) throw new Error("Docker did not answer");
          return host.containers.remove(...args);
        },
      },
    }));
    b.comesUp = false;
    const { id, server } = await serverOn(a, { running: true });
    await (await import("@/lib/services/port-reservations")).assignPortKeys();

    await moves.requestMove(id, b.nodeId, OWNER);
    const failed = await finished(id);
    expect(failed.pending).toEqual(expect.arrayContaining(["removeTargetContainer", "restartOnSource"]));
    // A container of it on the target may still publish the port there: still its own.
    const record = (await ServerModel.findById(id).lean())!;
    expect(record.move).toBeTruthy();
    expect([...(record.portKeys ?? [])].sort()).toEqual(
      [`${a.nodeId}:${server.port}/tcp`, `${b.nodeId}:${server.port}/tcp`].sort(),
    );

    removal.failing = false;
    await moves.settleMoves();
    expect((await moveOf(id))?.pending).toEqual([]);
    const after = (await ServerModel.findById(id).lean())!;
    expect(after.move).toBeFalsy();
    expect(after.portKeys).toEqual([`${a.nodeId}:${server.port}/tcp`]);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
  }, 60_000);

  it("are those of where it is once the move is over, and those it goes back to are reserved again", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await (await import("@/lib/services/port-reservations")).assignPortKeys();

    await moves.requestMove(id, b.nodeId, OWNER, { port: 27996 });
    expect((await finished(id)).state).toBe("moved");
    expect((await ServerModel.findById(id).lean())?.portKeys).toEqual([`${b.nodeId}:27996/tcp`]);

    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect((await ServerModel.findById(id).lean())?.portKeys).toEqual([`${a.nodeId}:${server.port}/tcp`]);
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
    expect(view.items.find((i) => i.name === blocked.server.name)).toMatchObject({
      reason: expect.stringMatching(/Port .* taken/),
      reasonCode: "PORT_IN_USE",
      reasonParams: { port: blocked.server.port },
    });
    expect(view.items.find((i) => i.name === closed.server.name)?.reasonCode).toBe("NODE_NOT_OPEN");
    expect(view.items.find((i) => i.name === first.server.name)?.left).toBe("source");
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

  it("writes down who moved what and who deleted the copies left on the source (design 6.5)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const kept = await serverOn(a, { backups: 1 });
    const gone = await serverOn(a, { backups: 1 });
    await ServerModel.deleteOne({ _id: gone.id });

    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    expect((await runOf(a.nodeId)).state).toBe("done");
    const moved = await ProjectLogModel.findOne({ action: "SERVER_MOVED" }).lean();
    expect(String(moved?.actor)).toBe(OWNER);
    expect(moved?.details).toMatchObject({ from: "node-a", to: "node-b", result: "moved" });
    // The run is marked done just before its entry is written (endRun): waited for.
    const emptied = await until(() => ProjectLogModel.findOne({ action: "HOST_EMPTIED" }).lean());
    expect(String(emptied.actor)).toBe(OWNER);

    await empty.confirmHostEmptying(a.nodeId, OWNER);
    expect((await runOf(a.nodeId)).state).toBe("confirmed");
    const deleted = await ProjectLogModel.find({ action: "SERVER_MOVE_SOURCE_DELETED" }).lean();
    // The moved server's copy, and the archive of the deleted server the run moved.
    expect(deleted.map((d) => String(d.actor))).toEqual([OWNER, OWNER]);
    expect(deleted.map((d) => d.details)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ host: "node-a", backups: 1, runId: expect.any(String) }),
        expect.objectContaining({ host: "node-a" }),
      ]),
    );
    expect(await exists(path.join(backupsDir(a), gone.archives[0].location))).toBe(false);
    expect(await exists(path.join(backupsDir(a), kept.archives[0].location))).toBe(false);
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
    expect(run.items[0].reasonCode).toBe("PANEL_RESTARTED");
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

// ---------------------------------------------------------------------------
// What the review of stage 6 asked for
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A user who holds nodes.manage. */
async function nodesAdmin(): Promise<string> {
  const { createUser } = await import("@/lib/services/user.service");
  const { user } = await createUser({
    username: `admin${++counter}`,
    email: `admin${counter}@test.com`,
    password: "password123",
    roles: [],
    permissions: [{ name: "nodes.manage", allow: true }],
  });
  return user._id.toString();
}

/** A project whose key ends where another project's server name begins: "proj-x" + "c" is "proj" + "x-c". */
async function clashingProject() {
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.updateOne(
    { key: "proj-x" },
    { $setOnInsert: { name: "Proj X", key: "proj-x", owner: OWNER, members: [] } },
    { upsert: true },
  );
}

/** A transfer order of the node that fails while `state.failing` holds. */
function flaky(name: keyof Host["transfer"], error = () => new Error("Input/output error")) {
  const state = { failing: true };
  const tamper = (host: Host): Host => ({
    ...host,
    transfer: {
      ...host.transfer,
      [name]: async (...args: unknown[]) => {
        if (state.failing) throw error();
        return (host.transfer[name] as (...a: unknown[]) => unknown)(...args);
      },
    },
  });
  return { state, tamper };
}

describe("the last step of a move", () => {
  it("is tried again when its write fails, and never goes back: the server stays on the target, nothing removed", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { running: true });
    const before = await treeOf(dir);
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let thrown = false;
    const spy = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { state?: string } } | undefined)?.$set;
      if (!thrown && set?.state === "moved") {
        thrown = true;
        return Promise.reject(new Error("connection reset by the database"));
      }
      return real(...args);
    }) as never);
    let move;
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      move = await finished(id);
    } finally {
      spy.mockRestore();
    }
    expect(thrown).toBe(true);
    expect(move.state).toBe("moved");
    const server = (await ServerModel.findById(id).lean())!;
    expect(server).toMatchObject({ host: b.nodeId, status: "running" });
    expect(server.move).toBeFalsy();
    expect(b.fake.containers.get(server.containerId!)?.running).toBe(true);
    expect(await treeOf(path.join(serversDir(b), `proj-${server.identifier}`))).toEqual(before);
    expect(await treeOf(leftDir(a, move._id.toString()))).toEqual(before);
    expect([...a.calls, ...b.calls].filter((c) => /remove|discard|withdraw/i.test(c))).toEqual([]);
  }, 60_000);

  it("going back after its folder was set aside puts the folder back before it starts on the source", async () => {
    const watched = { dir: "", seen: [] as boolean[] };
    const a = await nodeRunning("node-a", (host) => ({
      ...host,
      containers: {
        ...host.containers,
        deploy: async (server, spec) => {
          watched.seen.push(await exists(watched.dir));
          return host.containers.deploy(server, spec);
        },
      },
    }));
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { running: true });
    watched.dir = dir;
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    const moved = await finished(id);
    expect(moved.state).toBe("moved");
    expect(await exists(dir)).toBe(false);

    // As a move that went back after its last step would (what this stage's
    // first version did on an error there): its record says so.
    await ServerModel.updateOne({ _id: id }, { $set: { move: { id: moved._id, to: b.nodeId, since: new Date() } } });
    await ServerMoveModel.updateOne(
      { _id: moved._id },
      { $set: { state: "moving", step: "returning", error: "The connection was cut", driver: "a panel that is gone" } },
    );
    watched.seen = [];
    await moves.settleMoves();
    const back = await finished(id);
    expect(back.state).toBe("failed");
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");
    expect(watched.seen).toEqual([true]);
    expect(await treeOf(dir)).toEqual(before);
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    // What it had on the target waits there.
    expect(await exists(leftDir(b, moved._id.toString()))).toBe(true);
  }, 60_000);
});

describe("a cleanup that waits for a host", () => {
  it("on the target keeps the folder name, and never touches another server's folder of that name", async () => {
    await clashingProject();
    const a = await nodeRunning("node-a");
    const setAside = flaky("setAside");
    const b = await nodeRunning("node-b", setAside.tamper);
    b.comesUp = false;
    // "proj" + "x-c": the same folder name as "proj-x" + "c".
    const { id } = await serverOn(a, { running: true, identifier: "x-c" });
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("failed");
    expect(move.pending).toContain("setAsideOnTarget");

    // No other server gets the name on the target meanwhile.
    const folders = await import("@/lib/services/server-folders.service");
    await expect(
      folders.assertServerNamesFree({ projectKey: "proj-x", identifier: "c", host: b.nodeId }),
    ).rejects.toMatchObject({ code: "IDENTIFIER_TAKEN" });

    // A folder there that is not the move's (its marker names another move)
    // is left alone by the host.
    const there = path.join(serversDir(b), "proj-x-c");
    expect(await markerOf(there)).toBe(move._id.toString());
    await writeFile(path.join(there, MARKER), JSON.stringify({ move: "f".repeat(24), project: "proj-x", identifier: "c" }));
    const theirs = await treeOf(there);
    setAside.state.failing = false;
    await moves.settleMoves();
    expect(await treeOf(there)).toEqual(theirs);
    expect(await markerOf(there)).toBe("f".repeat(24));
    expect(await exists(leftDir(b, move._id.toString()))).toBe(false);
    expect((await moveOf(id))!.pending).toContain("setAsideOnTarget");
  }, 60_000);

  it("on the source keeps the folder name, and never touches another server's folder of that name", async () => {
    await clashingProject();
    const setAside = flaky("setAside");
    const a = await nodeRunning("node-a", setAside.tamper);
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { identifier: "x-d" });
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    expect(move.pending).toEqual(["setAside"]);
    expect(await markerOf(dir)).toBe(move._id.toString());

    const folders = await import("@/lib/services/server-folders.service");
    await expect(
      folders.assertServerNamesFree({ projectKey: "proj-x", identifier: "d", host: a.nodeId }),
    ).rejects.toMatchObject({ code: "IDENTIFIER_TAKEN" });

    await writeFile(path.join(dir, MARKER), JSON.stringify({ move: "e".repeat(24), project: "proj-x", identifier: "d" }));
    const theirs = await treeOf(dir);
    setAside.state.failing = false;
    await moves.settleMoves();
    expect(await treeOf(dir)).toEqual(theirs);
    expect(await markerOf(dir)).toBe("e".repeat(24));
    expect(await exists(leftDir(a, move._id.toString()))).toBe(false);
    expect((await moveOf(id))!.pending).toEqual(["setAside"]);
  }, 60_000);
});

describe("leftovers that must not stay for good", () => {
  it("a server whose move waits for its confirmation is not deleted until then", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    const servers = await import("@/lib/services/server.service");
    await expect(servers.deleteServer(id, OWNER)).rejects.toMatchObject({ statusCode: 409, code: "MOVE_UNCONFIRMED" });
    expect(await ServerModel.exists({ _id: id })).not.toBeNull();
    await moves.confirmMove(id, OWNER);
    const done = await finished(id);
    expect(done.state).toBe("confirmed");
    // Nor while a cleanup of a move that failed still waits for a host.
    await ServerMoveModel.updateOne({ _id: done._id }, { $set: { state: "failed", pending: ["setAsideOnTarget"] } });
    await expect(servers.deleteServer(id, OWNER)).rejects.toMatchObject({ code: "MOVE_UNCONFIRMED" });
    await ServerMoveModel.updateOne({ _id: done._id }, { $set: { state: "confirmed", pending: [] } });
    await servers.deleteServer(id, OWNER);
    expect(await ServerModel.exists({ _id: id })).toBeNull();
  }, 60_000);

  it("a copy left on a node that was revoked since is nothing left to remove", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    expect(await moves.movesAwaitingConfirmation()).toBe(1);

    await nodes.revokeNode(a.nodeId, OWNER);
    await moves.settleMoves();
    expect((await moveOf(id))!.state).toBe("confirmed");
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
    // Nothing was asked of the revoked node.
    expect(a.calls.filter((c) => /remove/i.test(c))).toEqual([]);
  }, 60_000);

  it("what is owed to a source that was revoked is dropped: its server is no longer held", async () => {
    const a = await nodeRunning("node-a");
    const { id, server } = await serverOn(a);
    const record = await ServerMoveModel.create({
      serverId: server._id,
      projectKey: "proj",
      identifier: server.identifier,
      serverName: server.name,
      from: a.nodeId,
      to: "local",
      startedBy: OWNER,
      state: "failed",
      step: "copying",
      wasRunning: true,
      stoppedByMove: true,
      pending: ["restartOnSource"],
    });
    await ServerModel.updateOne({ _id: id }, { $set: { move: { id: record._id, to: "local", since: new Date() } } });
    // A run of the node, one of whose archives waits for its confirmation.
    await HostEmptyRunModel.create({
      from: a.nodeId,
      to: "local",
      startedBy: OWNER,
      state: "done",
      items: [{ kind: "backup", refId: new mongoose.Types.ObjectId(), name: "x", state: "moved", fromPath: "x/y.tar.gz" }],
    });
    expect(await moves.movesAwaitingConfirmation()).toBe(2);

    await nodes.revokeNode(a.nodeId, OWNER);
    await moves.settleMoves();
    expect((await moveOf(id))!.pending).toEqual([]);
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
  }, 60_000);

  it("a confirmation that keeps failing is given up by an admin: what is left is listed, nothing removed", async () => {
    const a = await nodeRunning("node-a", flaky("removeAside").tamper);
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    await moves.confirmMove(id, OWNER);
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "confirming" && !!now.error;
    });
    // Tried again, but no longer something the self-update waits for.
    expect(await moves.activeMoveCount()).toBe(0);
    const { countInFlight } = await import("@/lib/services/app-update.service");
    expect(await countInFlight()).toBe(0);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "confirming", canGiveUp: false });

    await expect(moves.giveUpMove(id, OWNER)).rejects.toMatchObject({ statusCode: 403 });
    const admin = await nodesAdmin();
    expect(await moves.moveView(id, admin)).toMatchObject({ canGiveUp: true });
    const view = await moves.giveUpMove(id, admin);
    expect(view).toMatchObject({
      state: "confirmed",
      givenUp: {
        host: { id: a.nodeId },
        folder: `.aethera-left-${move._id.toString()}`,
        archives: [move.backups[0].fromPath],
      },
    });
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "confirmed", givenUp: { folder: expect.any(String) } });
    // The archive names are the server's backups': who may not see them sees how many (#140).
    const member = new mongoose.Types.ObjectId().toString();
    expect((await moves.moveView(id, member))!.givenUp).toMatchObject({ archives: [], archiveCount: 1 });
    expect((await moves.moveView(id, OWNER))!.givenUp).toMatchObject({ archives: [move.backups[0].fromPath], archiveCount: 1 });
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
    expect(await ProjectLogModel.findOne({ action: "SERVER_MOVED", "details.result": "givenUp" }).lean()).not.toBeNull();
    // It is not tried any more, and nothing was removed.
    await sleep(400);
    expect((await moveOf(id))!.state).toBe("confirmed");
    expect(await exists(leftDir(a, move._id.toString()))).toBe(true);
    expect(await exists(path.join(backupsDir(a), `${id}/backup-0.tar.gz`))).toBe(true);
    await expect(moves.giveUpMove(id, admin)).rejects.toMatchObject({ statusCode: 409 });
  }, 60_000);

  it("a going back that keeps failing is given up: the server stays on the target, as after the move", async () => {
    const a = await nodeRunning("node-a", flaky("restoreAside").tamper);
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a, { backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && !!now.error;
    });
    expect((await moveOf(id))!.step).toBe("revertRestoring");
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);

    const view = await moves.giveUpMove(id, await nodesAdmin());
    // The move stands; why going back failed is no reason shown for it.
    expect(view).toMatchObject({ state: "moved", error: null, errorCode: null });
    const after = (await ServerModel.findById(id).lean())!;
    expect(after.host).toBe(b.nodeId);
    expect(after.move).toBeFalsy();
    expect(await BackupModel.findById(move.backups[0].backupId).lean()).toMatchObject({ host: b.nodeId });
    expect(await exists(path.join(serversDir(b), `proj-${server.identifier}`))).toBe(true);
    expect(await exists(leftDir(a, move._id.toString()))).toBe(true);
  }, 60_000);
});

describe("a going back that failed once", () => {
  it("ends without the old reason once it was tried again and worked", async () => {
    const restore = flaky("restoreAside");
    const a = await nodeRunning("node-a", restore.tamper);
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && !!now.error;
    });
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "reverting", errorCode: "MOVE_FAILED" });

    restore.state.failing = false;
    await moves.settleMoves();
    const move = await finished(id);
    expect(move.state).toBe("reverted");
    expect(move.error).toBeUndefined();
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "reverted", error: null, errorCode: null });
  }, 60_000);
});

describe("a panel restart after the switch, with the target back only later", () => {
  it("waits for the target and goes on: it never goes back for a host that is away", async () => {
    const a = await nodeRunning("node-a");
    let reached = false;
    let release: () => void = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        placeReceived: async (moveId, ref) => {
          if (!reached) {
            reached = true;
            await blocked;
          }
          return host.transfer.placeReceived(moveId, ref);
        },
      },
    }));
    const { id, dir, server } = await serverOn(a);
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    await until(() => reached);
    expect((await ServerModel.findById(id).lean())?.host).toBe(b.nodeId);

    // The panel restarts while the target is away.
    await away(b);
    transfer.forgetTransfers();
    moves.forgetMoveDriver();
    await moves.settleMoves();
    const waiting = await until(async () => {
      const now = await moveOf(id);
      return now?.waitingFor ? now : null;
    });
    expect(waiting).toMatchObject({ state: "moving", waitingFor: b.nodeId });
    expect((await ServerModel.findById(id).lean())?.host).toBe(b.nodeId);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "moving", waitingFor: { id: b.nodeId } });
    expect(await moves.activeMoveCount()).toBe(0);
    expect(await treeOf(dir)).toEqual(before);

    // The node's own order ends meanwhile; then it connects again and the move goes on to its end.
    release();
    await until(() => exists(path.join(serversDir(b), `proj-${server.identifier}`)));
    await back(b);
    await moves.settleMoves();
    const move = await finished(id);
    expect(move.state).toBe("moved");
    expect(move.waitingFor).toBeFalsy();
    expect(await treeOf(path.join(serversDir(b), `proj-${server.identifier}`))).toEqual(before);
    expect(await treeOf(leftDir(a, move._id.toString()))).toEqual(before);
  }, 60_000);
});

describe("going back and confirming at the same moment", () => {
  it("leave the server unmarked and the move in one state", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");

    // The confirmation comes just as going back marks the server.
    const real = ServerModel.updateOne.bind(ServerModel) as (...args: unknown[]) => unknown;
    let confirming: Promise<unknown> | null = null;
    const spy = vi.spyOn(ServerModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { move?: unknown } } | undefined)?.$set;
      if (!confirming && set?.move) {
        confirming = moves.confirmMove(id, OWNER).then(
          () => "confirmed",
          (err: { statusCode?: number }) => err.statusCode,
        );
        return confirming.then(() => real(...args));
      }
      return real(...args);
    }) as never);
    try {
      await moves.revertMove(id, OWNER, { understood: true });
    } finally {
      spy.mockRestore();
    }
    expect(await confirming).toBe(409);
    const move = await finished(id);
    expect(move.state).toBe("reverted");
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);
});

describe("moves at the same time", () => {
  it("copy at most two per node; the others wait their turn, still running", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a);
    const two = await serverOn(a);
    const three = await serverOn(a, { running: true });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    onPiece = async (method, _index, nodeId) => {
      if (method === "GET" && nodeId === b.nodeId) await held;
    };
    await moves.requestMove(one.id, b.nodeId, OWNER);
    await moves.requestMove(two.id, b.nodeId, OWNER);
    await moves.requestMove(three.id, b.nodeId, OWNER);
    await until(async () => (await ServerMoveModel.countDocuments({ step: "copying" })) === 2);
    await sleep(300);
    expect(await ServerMoveModel.countDocuments({ step: "copying" })).toBe(2);
    expect((await moveOf(three.id))!.step).toBe("queued");
    expect(await moves.moveView(three.id, OWNER)).toMatchObject({ state: "moving", step: "queued" });
    // It still runs while it waits.
    expect((await ServerModel.findById(three.id).lean())?.status).toBe("running");

    onPiece = null;
    release();
    for (const s of [one, two, three]) expect((await finished(s.id)).state).toBe("moved");
    expect(await ServerModel.findById(three.id).lean()).toMatchObject({ host: b.nodeId, status: "running" });
  }, 60_000);
});

describe("archives a record refers to", () => {
  async function archiveOn(where: Running, location: string) {
    const bytes = Buffer.from("an archive somebody keeps ".repeat(200));
    await mkdir(path.dirname(path.join(backupsDir(where), location)), { recursive: true });
    await writeFile(path.join(backupsDir(where), location), bytes);
    return {
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      recordPath: hosts.recordPath(where.nodeId, location),
    };
  }

  it("are not removed by a run settled after a restart", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const location = `${new mongoose.Types.ObjectId().toString()}/kept.tar.gz`;
    const archive = await archiveOn(b, location);
    await BackupModel.create({
      serverId: new mongoose.Types.ObjectId(),
      name: "kept",
      filename: "kept.tar.gz",
      path: hosts.recordPath(a.nodeId, `${new mongoose.Types.ObjectId().toString()}/kept.tar.gz`),
      host: a.nodeId,
      copies: [{ host: b.nodeId, path: archive.recordPath, size: archive.bytes.length }],
      size: archive.bytes.length,
      status: "completed",
      createdBy: OWNER,
    });
    await HostEmptyRunModel.create({
      from: a.nodeId,
      to: b.nodeId,
      startedBy: OWNER,
      state: "running",
      driver: "a panel that is gone",
      items: [
        {
          kind: "backup",
          refId: new mongoose.Types.ObjectId(),
          name: "kept",
          state: "moving",
          toPath: archive.recordPath,
          size: archive.bytes.length,
          sha256: archive.sha256,
        },
      ],
    });
    await empty.settleRuns();
    expect(await readFile(path.join(backupsDir(b), location))).toEqual(archive.bytes);
  }, 60_000);

  it("as one of its copies are not removed by a move's cleanup", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const location = `${new mongoose.Types.ObjectId().toString()}/copy.tar.gz`;
    const archive = await archiveOn(b, location);
    const backup = await BackupModel.create({
      serverId: new mongoose.Types.ObjectId(),
      name: "kept",
      filename: "copy.tar.gz",
      path: hosts.recordPath(a.nodeId, `${new mongoose.Types.ObjectId().toString()}/copy.tar.gz`),
      host: a.nodeId,
      copies: [{ host: b.nodeId, path: archive.recordPath, size: archive.bytes.length }],
      size: archive.bytes.length,
      status: "completed",
      createdBy: OWNER,
    });
    await ServerMoveModel.create({
      serverId: backup.serverId,
      projectKey: "proj",
      identifier: "gone",
      serverName: "gone",
      from: a.nodeId,
      to: b.nodeId,
      startedBy: OWNER,
      state: "failed",
      step: "backups",
      pending: ["removeCopies"],
      backups: [
        {
          backupId: backup._id,
          fromHost: a.nodeId,
          fromPath: backup.path,
          toHost: b.nodeId,
          toPath: archive.recordPath,
          size: archive.bytes.length,
          sha256: archive.sha256,
          copied: true,
        },
      ],
    });
    await moves.settleMoves();
    expect(await readFile(path.join(backupsDir(b), location))).toEqual(archive.bytes);
  }, 60_000);
});

describe("a change to the server's files", () => {
  it("that began before the mark ends before the copy, and is in it; one that begins after is refused", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let writing = false;
    const a = await nodeRunning("node-a", (host) => ({
      ...host,
      files: {
        ...host.files,
        write: async (...args: Parameters<Host["files"]["write"]>) => {
          writing = true;
          await gate;
          return host.files.write(...args);
        },
      },
    }));
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    const files = await import("@/lib/services/file.service");
    const write = files.writeFile(id, "notes.txt", "written while the move began");
    await until(() => writing);
    await moves.requestMove(id, b.nodeId, OWNER);
    await sleep(400);
    expect(["queued", "marked", "stopping", "listing"]).toContain((await moveOf(id))!.step);
    await expect(files.writeFile(id, "later.txt", "x")).rejects.toMatchObject({ code: "SERVER_MOVING" });

    release();
    await write;
    expect((await finished(id)).state).toBe("moved");
    expect(await readFile(path.join(serversDir(b), `proj-${server.identifier}`, "notes.txt"), "utf-8")).toBe(
      "written while the move began",
    );
  }, 60_000);
});

describe("the one confirmation of a run", () => {
  it("lists what it could not confirm, and can be given again", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done");
    // No second run while this one waits for its confirmation.
    await expect(empty.startHostEmptying(a.nodeId, b.nodeId, OWNER)).rejects.toMatchObject({ code: "EMPTY_UNCONFIRMED" });

    await away(a);
    await empty.confirmHostEmptying(a.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done");
    const blocked = (await empty.emptyRunView(a.nodeId))!;
    expect(blocked.items[0]).toMatchObject({ left: "source", confirmBlocked: { code: "HOST_UNREACHABLE" } });
    expect(blocked.canConfirm).toBe(true);
    expect((await moveOf(one.id))!.state).toBe("moved");

    await back(a);
    await empty.confirmHostEmptying(a.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "confirmed");
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ left: null, confirmBlocked: null });
    expect((await moveOf(one.id))!.state).toBe("confirmed");
    // Now a new run may start.
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
  }, 60_000);
});

describe("a panel restart before the copy", () => {
  it("during the chat warning: the server keeps running, and nothing says it could not be started", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { running: true });
    const container = (await ServerModel.findById(id).lean())!.containerId!;
    await moves.requestMove(id, b.nodeId, OWNER, { warnSeconds: 1 });
    await until(async () => (await moveOf(id))?.step === "stopping");

    moves.forgetMoveDriver();
    await moves.settleMoves();
    const move = (await moveOf(id))!;
    expect(move).toMatchObject({ state: "failed", errorCode: "PANEL_RESTARTED", notRestarted: false });
    expect(move.error).not.toMatch(/could not be started/);
    expect(await ServerModel.findById(id).lean()).toMatchObject({ status: "running", containerId: container });
    // The loop of the panel before the restart wakes after the warning and stops nothing.
    await sleep(1_300);
    expect(a.fake.containers.get(container)?.running).toBe(true);
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);

  it("in the stop itself: the stop is finished and the server started again", async () => {
    let stopping = false;
    let hold = true;
    const a = await nodeRunning("node-a", (host) => ({
      ...host,
      containers: {
        ...host.containers,
        // A stop for good is a graceful removal.
        remove: async (...args: Parameters<Host["containers"]["remove"]>) => {
          if (hold && args[1]?.mode === "graceful") {
            hold = false;
            stopping = true;
            // The panel that asked for this stop is gone before it ends.
            await new Promise(() => {});
          }
          return host.containers.remove(...args);
        },
      },
    }));
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { running: true });
    await moves.requestMove(id, b.nodeId, OWNER);
    await until(() => stopping);
    expect((await ServerModel.findById(id).lean())?.status).toBe("stopping");

    // A restart: the operations of the panel before are gone with it.
    moves.forgetMoveDriver();
    (globalThis as { __aetheraLifecycleOps?: Map<string, number> }).__aetheraLifecycleOps?.clear();
    await moves.settleMoves();
    const move = (await moveOf(id))!;
    expect(move).toMatchObject({ state: "failed", errorCode: "PANEL_RESTARTED", notRestarted: false });
    const server = (await ServerModel.findById(id).lean())!;
    expect(server).toMatchObject({ status: "running", host: a.nodeId });
    expect(a.fake.containers.get(server.containerId!)?.running).toBe(true);
    expect(server.move).toBeFalsy();
  }, 60_000);
});

// ---------------------------------------------------------------------------
// What the review of stage 8 asked for
// ---------------------------------------------------------------------------

/** The stream with `from` written as `to` (of the same length) wherever a chunk holds it. */
function rewritten(stream: ReadableStream<Uint8Array>, from: string, to: string): ReadableStream<Uint8Array> {
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const bytes = Buffer.from(chunk);
        for (let at = bytes.indexOf(from); at !== -1; at = bytes.indexOf(from, at + 1)) bytes.write(to, at);
        controller.enqueue(bytes);
      },
    }),
  );
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("what passes through the panel", () => {
  it("is held against the source's listing: a copy changed on its way fails before the switch, whatever the target says", async () => {
    let listed: FolderListing | null = null;
    const a = await nodeRunning("node-a", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        listServer: async (ref) => (listed = await host.transfer.listServer(ref)),
        sendServer: async (ref, by) => {
          const sent = await host.transfer.sendServer(ref, by);
          return { ...sent, stream: rewritten(sent.stream, "motd=hello", "motd=HELLO") };
        },
      },
    }));
    // A target that says it got just what the source listed.
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: { ...host.transfer, listReceived: async () => listed! },
    }));
    const { id, dir } = await serverOn(a);
    const before = await treeOf(dir);

    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move).toMatchObject({ state: "failed", step: "copying", errorCode: "MOVE_VERIFY_FAILED" });
    expect(move.error).toMatch(/server\.properties/);
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(a.nodeId);
    expect(server.move).toBeFalsy();
    // Nothing on the source was touched; nothing of the move is left on the target.
    expect(await treeOf(dir)).toEqual(before);
    expect(a.calls.filter((c) => /setAside|restore|remove|discard|withdraw/i.test(c))).toEqual([]);
    expect(await noMoveFolders(b)).toEqual([]);
  }, 60_000);

  /** A source whose archives change on their way, and a target that says they arrived as the source has them. */
  async function lyingArchives() {
    const lie: { sum: { size: number; sha256: string } | null } = { sum: null };
    const a = await nodeRunning("node-a", (host) => ({
      ...host,
      backups: {
        ...host.backups,
        open: async (location, by) => {
          const opened = await host.backups.open(location, by);
          return { ...opened, stream: rewritten(opened.stream, "archive 0", "ARCHIVE 0") };
        },
      },
    }));
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        checksumArchive: async (location) => lie.sum ?? host.transfer.checksumArchive(location),
      },
    }));
    return { a, b, lie };
  }

  it("is held against the source's checksum for each archive: one changed on its way fails the move before the switch", async () => {
    const { a, b, lie } = await lyingArchives();
    const { id, archives } = await serverOn(a, { backups: 1 });
    lie.sum = { size: archives[0].bytes.length, sha256: sha256Of(archives[0].bytes) };

    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move).toMatchObject({
      state: "failed",
      errorCode: "BACKUP_VERIFY_FAILED",
      errorParams: { name: "backup-0.tar.gz" },
    });
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    expect(await readFile(path.join(backupsDir(a), archives[0].location))).toEqual(archives[0].bytes);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(false);
  }, 60_000);

  it("is held against the source's checksum in a run of \"empty this host\" too: the archive is not moved", async () => {
    const { a, b, lie } = await lyingArchives();
    const gone = await serverOn(a, { backups: 1 });
    await ServerModel.deleteOne({ _id: gone.id });
    lie.sum = { size: gone.archives[0].bytes.length, sha256: sha256Of(gone.archives[0].bytes) };

    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done");
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({
      state: "failed",
      reasonCode: "BACKUP_VERIFY_FAILED",
    });
    expect(await BackupModel.findById(gone.archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    expect(await readFile(path.join(backupsDir(a), gone.archives[0].location))).toEqual(gone.archives[0].bytes);
    expect(await exists(path.join(backupsDir(b), gone.archives[0].location))).toBe(false);
  }, 60_000);
});

describe("a move that goes back after the source's folder was set aside", () => {
  /**
   * The write after the source's folder was set aside fails; before it, the
   * target is revoked (so the move goes back) and `meanwhile` happens.
   */
  function failingLastWrite(target: () => Running, meanwhile: () => Promise<void>) {
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    const state = { thrown: false };
    const spy = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { state?: string } } | undefined)?.$set;
      if (!state.thrown && set?.state === "moved") {
        state.thrown = true;
        return (async () => {
          await meanwhile();
          await nodes.revokeNode(target().nodeId, OWNER);
          throw new Error("connection reset by the database");
        })();
      }
      return real(...args);
    }) as never);
    return { state, spy };
  }

  it("owes the source its folder while the source is away, and puts it back once it connects", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    // Not running: nothing is started on the source again, but its folder must come back.
    const { id, dir } = await serverOn(a);
    const before = await treeOf(dir);
    const last = failingLastWrite(() => b, () => away(a));
    let move;
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      move = await finished(id);
    } finally {
      last.spy.mockRestore();
    }
    expect(last.state.thrown).toBe(true);
    expect(move).toMatchObject({ state: "failed", pending: ["restoreAsideOnSource"] });
    expect(await exists(dir)).toBe(false);
    expect(await exists(leftDir(a, move._id.toString()))).toBe(true);
    // The server is held meanwhile: nothing makes an empty folder of its name.
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.host).toBe(a.nodeId);
    expect(server.move).toBeTruthy();
    expect(await moves.movesAwaitingConfirmation()).toBe(1);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ state: "failed", pending: ["restoreAsideOnSource"] });

    await back(a);
    await moves.settleMoves();
    await until(async () => (await moveOf(id))?.pending.length === 0);
    expect(a.calls).toContain("restoreAside");
    expect(await treeOf(dir)).toEqual(before);
    expect(await exists(leftDir(a, move._id.toString()))).toBe(false);
    expect((await moveOf(id))!.asideOnSource).toBeFalsy();
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);

  it("owes the source its folder when putting it back failed, and puts it back on the next try", async () => {
    const restore = flaky("restoreAside");
    const a = await nodeRunning("node-a", restore.tamper);
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a);
    const before = await treeOf(dir);
    const last = failingLastWrite(() => b, async () => {});
    let move;
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      move = await finished(id);
    } finally {
      last.spy.mockRestore();
    }
    expect(move).toMatchObject({ state: "failed", pending: ["restoreAsideOnSource"] });
    expect(await exists(dir)).toBe(false);

    restore.state.failing = false;
    await moves.settleMoves();
    await until(async () => (await moveOf(id))?.pending.length === 0);
    expect(await treeOf(dir)).toEqual(before);
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
  }, 60_000);
});

describe("a going back whose folder on the target lost the move's mark", () => {
  it("waits with a reason of its own, and an admin of the nodes has the folder set aside anyway", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    const live = path.join(serversDir(b), `proj-${server.identifier}`);
    // Taken out by hand, by a plugin, or by restoring an older backup.
    await rm(path.join(live, MARKER));

    await moves.revertMove(id, OWNER, { understood: true });
    const stalled = await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && now.error ? now : null;
    });
    expect(stalled).toMatchObject({
      step: "revertSettingAside",
      errorCode: "MOVE_MARK_MISSING",
      errorParams: { host: "node-b" },
    });
    expect(await exists(live)).toBe(true);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ errorCode: "MOVE_MARK_MISSING", canMarkAgain: false });
    await expect(moves.markMoveAgain(id, OWNER)).rejects.toMatchObject({ statusCode: 403 });
    const admin = await nodesAdmin();
    expect(await moves.moveView(id, admin)).toMatchObject({ canMarkAgain: true });

    await moves.markMoveAgain(id, admin);
    const done = await finished(id);
    expect(done.state).toBe("reverted");
    expect(done.error).toBeUndefined();
    expect(await exists(live)).toBe(false);
    expect(await markerOf(leftDir(b, move._id.toString()))).toBe(move._id.toString());
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    await expect(moves.markMoveAgain(id, admin)).rejects.toMatchObject({ statusCode: 409, code: "NOTHING_TO_MARK" });
  }, 60_000);

  it("is not marked again while an admin gives it up (M5)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await rm(path.join(serversDir(b), `proj-${server.identifier}`, MARKER));
    await moves.revertMove(id, OWNER, { understood: true });
    const stalled = await until(async () => {
      const now = await moveOf(id);
      return now?.errorCode === "MOVE_MARK_MISSING" ? now : null;
    });
    await moves.movesDriven(stalled._id.toString());
    // Taken by a give-up (as giveUpMove takes it) that has not ended it yet.
    await ServerMoveModel.updateOne({ _id: stalled._id }, { $set: { driver: "given-up-test" } });
    const admin = await nodesAdmin();

    expect(await moves.moveView(id, admin)).toMatchObject({ canMarkAgain: false });
    await expect(moves.markMoveAgain(id, admin)).rejects.toMatchObject({ statusCode: 409, code: "NOTHING_TO_MARK" });
    expect((await moveOf(id))?.driver).toBe("given-up-test");
  }, 60_000);
});

describe("a confirmed move", () => {
  it("takes its mark out of the server's folder on the host it runs on now", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server, dir } = await serverOn(a);
    const before = await treeOf(dir);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    const live = path.join(serversDir(b), `proj-${server.identifier}`);
    expect(await markerOf(live)).toBe(move._id.toString());

    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    await until(async () => (await markerOf(live)) === null);
    expect(b.calls).toContain("unmarkServer");
    expect(await treeOf(live)).toEqual(before);
  }, 60_000);

  it("of a run of \"empty this host\" takes the mark out as well", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done");
    const live = path.join(serversDir(b), `proj-${one.server.identifier}`);
    expect(await markerOf(live)).not.toBeNull();

    await empty.confirmHostEmptying(a.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "confirmed");
    await until(async () => (await markerOf(live)) === null);
  }, 60_000);

  it("of a run of \"empty this host\" confirmed while the run still writes down how it ended is carried out", async () => {
    // The run is "done" as soon as that is written; what it writes down after
    // (the audit entry) still holds it in the hands of the process. A
    // confirmation in that moment is carried out all the same.
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const one = await serverOn(a);
    const real = HostEmptyRunModel.updateOne.bind(HostEmptyRunModel) as (...args: unknown[]) => Promise<unknown>;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    const spy = vi.spyOn(HostEmptyRunModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const set = (args[1] as { $set?: { state?: string } } | undefined)?.$set;
      if (!holding && set?.state === "done") {
        holding = true;
        return real(...args).then(async (result) => {
          await held;
          return result;
        });
      }
      return real(...args);
    }) as never);
    try {
      await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
      await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done");
      expect(holding).toBe(true);
      await empty.confirmHostEmptying(a.nodeId, OWNER);
    } finally {
      release();
      spy.mockRestore();
    }
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "confirmed");
    await until(async () => (await markerOf(path.join(serversDir(b), `proj-${one.server.identifier}`))) === null);
  }, 60_000);

  it("owes nothing to the host the server runs on when that host is away", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await away(b);

    await moves.confirmMove(id, OWNER);
    const done = await finished(id);
    expect(done).toMatchObject({ state: "confirmed", pending: [] });
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
    await back(b);
    await moves.settleMoves();
    expect(b.calls).not.toContain("unmarkServer");
  }, 60_000);
});

describe("the folder key of a moved server", () => {
  // One folder name per host is kept by the database (the unique folder key,
  // `<host>:<folder>`): a move puts the record on its new host with the key
  // it has there, and going back with the source's.
  it("is the target's after the move, and the source's again after going back", async () => {
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn("local");
    const folder = `${server.projectKey}-${server.identifier}`;

    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    expect((await ServerModel.findById(id).lean())?.folderKey).toBe(`${b.nodeId}:${folder}`);

    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect((await ServerModel.findById(id).lean())?.folderKey).toBe(`local:${folder}`);
  }, 60_000);

  it("is left out where another server's record holds it, and the move goes on", async () => {
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn("local");
    const folder = `${server.projectKey}-${server.identifier}`;
    // A record that holds the key without having that folder name.
    await ServerModel.collection.insertOne({
      name: "other",
      projectKey: "proj",
      identifier: `other-${server.identifier}`,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: port++,
      memory: 1024,
      status: "stopped",
      host: b.nodeId,
      folderKey: `${b.nodeId}:${folder}`,
      access: [],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await moves.requestMove(id, b.nodeId, OWNER);

    expect((await finished(id)).state).toBe("moved");
    const moved = (await ServerModel.findById(id).lean())!;
    expect(moved.host).toBe(b.nodeId);
    expect(moved.folderKey).toBeUndefined();
    warn.mockRestore();
  }, 60_000);
});

describe("a backup whose checksum was written down when it was made", () => {
  // Its copy to another host must be that archive: the source's sum, what
  // passed through the panel and the target's sum all equal the stored one.
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  it("travels with a move when the archive is the one that was made", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, archives } = await serverOn(a, { backups: 1 });
    await BackupModel.updateOne({ _id: archives[0].id }, { $set: { sha256: sha256(archives[0].bytes) } });

    await moves.requestMove(id, b.nodeId, OWNER);

    expect((await finished(id)).state).toBe("moved");
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({ host: b.nodeId });
  }, 60_000);

  it("fails the move when the source's archive is not the one that was made, and touches nothing", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir, archives } = await serverOn(a, { backups: 1 });
    const before = await treeOf(dir);
    // The archive changed after it was made (or the record's checksum is another's).
    await BackupModel.updateOne({ _id: archives[0].id }, { $set: { sha256: "f".repeat(64) } });

    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);

    expect(move.state).toBe("failed");
    expect(move.errorCode).toBe("BACKUP_CHECKSUM_DIFFERS");
    expect(move.errorParams).toMatchObject({ name: "backup-0.tar.gz" });
    expect((await ServerModel.findById(id).lean())?.host).toBe(a.nodeId);
    expect(await BackupModel.findById(archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    expect(await treeOf(dir)).toEqual(before);
    expect(await readFile(path.join(backupsDir(a), archives[0].location))).toEqual(archives[0].bytes);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(false);
    expect(a.calls.filter((c) => /remove|discard|withdraw|setAside/i.test(c))).toEqual([]);
  }, 60_000);

  it("is not moved by emptying a host when its archive is not the one that was made", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    // A backup of a server that was deleted.
    const gone = await serverOn(a, { backups: 1 });
    await ServerModel.deleteOne({ _id: gone.id });
    await BackupModel.updateOne({ _id: gone.archives[0].id }, { $set: { sha256: "f".repeat(64) } });

    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => {
      const run = await HostEmptyRunModel.findOne({ from: a.nodeId }).lean();
      return run && !["running", "stopping", "confirming"].includes(run.state) ? run : null;
    }, 30_000);

    const view = (await empty.emptyRunView(a.nodeId))!;
    expect(view.items.find((i) => i.name === `${gone.server.name} (backup-0.tar.gz)`)).toMatchObject({
      state: "failed",
      reasonCode: "BACKUP_CHECKSUM_DIFFERS",
    });
    expect(await BackupModel.findById(gone.archives[0].id).lean()).toMatchObject({ host: a.nodeId });
    expect(await readFile(path.join(backupsDir(a), gone.archives[0].location))).toEqual(gone.archives[0].bytes);
    expect(await exists(path.join(backupsDir(b), gone.archives[0].location))).toBe(false);
  }, 60_000);
});

describe("an admin who has a move's folder set aside anyway", () => {
  it("is written down: who, which server, which move", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    await rm(path.join(serversDir(b), `proj-${server.identifier}`, MARKER));
    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && now.errorCode === "MOVE_MARK_MISSING" ? now : null;
    });
    const admin = await nodesAdmin();

    await moves.markMoveAgain(id, admin);

    const entry = await ProjectLogModel.findOne({ action: "SERVER_MOVE_MARKED_AGAIN" }).lean();
    expect(entry).toMatchObject({
      projectKey: "proj",
      details: {
        serverId: id,
        name: server.name,
        host: "node-b",
        hostId: b.nodeId,
        moveId: move._id.toString(),
      },
    });
    expect(String(entry?.actor)).toBe(admin);
    expect((await finished(id)).state).toBe("reverted");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Servers reached by name (hostname routing)
// ---------------------------------------------------------------------------

/** A point a step waits at: `reached` once the step got there, on until `open`. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  let reach: () => void = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  return {
    reached,
    open,
    pass: async () => {
      reach();
      await opened;
    },
  };
}

/** A node's transfer order that waits at `at` before it runs. */
function waitsAt(name: keyof Host["transfer"], at: ReturnType<typeof gate>) {
  return (host: Host): Host => ({
    ...host,
    transfer: {
      ...host.transfer,
      [name]: async (...args: unknown[]) => {
        await at.pass();
        return (host.transfer[name] as (...a: unknown[]) => unknown)(...args);
      },
    },
  });
}

/** Players reach the node's servers by name under `domain`, and the node at `address`. */
async function withDomain(r: Running, domain: string | null, address?: string) {
  await NodeModel.updateOne(
    { _id: r.nodeId },
    domain ? { $set: { playersDomain: domain, ...(address ? { address } : {}) } } : { $unset: { playersDomain: 1 } },
  );
}

/** A server reached as `name` under its host's domain (stopped, or started once routed). */
async function serverByName(
  where: Running | "local",
  name: string,
  options: { running?: boolean; projectKey?: string; serverType?: string } = {},
) {
  const made = await serverOn(where, { projectKey: options.projectKey });
  await ServerModel.updateOne(
    { _id: made.id },
    {
      $set: {
        route: { name },
        routeKey: `${hostId(where)}:${name}`,
        port: 25565,
        ...(options.serverType ? { serverType: options.serverType } : {}),
      },
    },
  );
  if (options.running) {
    const servers = await import("@/lib/services/server.service");
    await servers.beginStartServer(made.id, OWNER);
    await until(async () => (await ServerModel.findById(made.id).lean())?.status === "running");
  }
  return made;
}

/** The names the host's router was last told to route, with the server each goes to. */
function wished(r: Running): string[] {
  return (r.fake.routing.applied.at(-1)?.routes ?? []).map((route) => `${route.name}>${route.server.id}`);
}

describe("a server reached by name", () => {
  it("moves a routed server to a host with a domain: the source's wish loses it, the target's gains it at the switch", async () => {
    const listing = gate();
    const placing = gate();
    const a = await nodeRunning("node-a", waitsAt("markServer", listing));
    const b = await nodeRunning("node-b", waitsAt("placeReceived", placing));
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby", { running: true });
    await sync.syncRoutes(a.nodeId);
    expect(wished(a)).toEqual([`lobby>${id}`]);

    await moves.requestMove(id, b.nodeId, OWNER);
    // Stopped and about to be copied: nothing changed for either router, and the name is kept for it on the target.
    await listing.reached;
    expect(wished(a)).toEqual([`lobby>${id}`]);
    expect(b.fake.routing.applied.flatMap((w) => w.routes)).toEqual([]);
    expect((await ServerModel.findById(id).lean())?.move).toMatchObject({ to: b.nodeId, routeName: "lobby" });
    expect(await serverRouting.isRouteNameFree(b.nodeId, "lobby")).toBe(false);
    listing.open();

    // Switched: the source's router lost it, the target's has it.
    await placing.reached;
    expect(wished(a)).toEqual([]);
    expect(wished(b)).toEqual([`lobby>${id}`]);
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: b.nodeId,
      route: { name: "lobby" },
      routeKey: `${b.nodeId}:lobby`,
    });
    placing.open();

    const move = await finished(id);
    expect(move).toMatchObject({ state: "moved", route: { name: "lobby" }, previousRoute: { name: "lobby" }, previousPort: 25565 });
    const server = (await ServerModel.findById(id).lean())!;
    expect(server.status).toBe("running");
    expect(server.move).toBeFalsy();
    // Made routed on the target: no game port of its own there.
    const container = b.fake.containers.get(server.containerId!)!;
    expect(container.spec.routing).toBeDefined();
    expect(container.ports).not.toContain(25565);
    // Never a wish that routed it on both hosts.
    expect(a.fake.routing.applied.map((w) => w.routes.length)).toEqual([1, 0]);
  }, 60_000);

  it("asks for another name when the name is taken on the target", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    const holder = await serverByName(b, "lobby", { projectKey: "other" });

    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 409, code: "ROUTE_NAME_TAKEN" });
    for (const route of [{ name: "-x" }, { name: "xn--80ak6aa92e" }, "lobby2", { name: 7 }, null]) {
      await expect(moves.requestMove(id, b.nodeId, OWNER, { route })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await moveOf(id)).toBeNull();
    expect((await ServerModel.findById(id).lean())?.move ?? null).toBeNull();

    await moves.requestMove(id, b.nodeId, OWNER, { route: { name: " Lobby2 " } });
    expect(await serverRouting.isRouteNameFree(b.nodeId, "lobby2")).toBe(false);
    const move = await finished(id);
    expect(move).toMatchObject({ state: "moved", route: { name: "lobby2" }, previousRoute: { name: "lobby" } });
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: b.nodeId,
      route: { name: "lobby2" },
      routeKey: `${b.nodeId}:lobby2`,
    });
    expect(wished(b)).toEqual([`lobby>${holder.id}`, `lobby2>${id}`]);
  }, 60_000);

  it("gives a routed server the given port on a host without a domain, checked there", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    const { id } = await serverByName(a, "lobby", { running: true });
    await sync.syncRoutes(a.nodeId);

    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 400, code: "PORT_NEEDED" });
    b.fake.listen(27100);
    await expect(moves.requestMove(id, b.nodeId, OWNER, { port: 27100 })).rejects.toMatchObject({ code: "PORT_IN_USE" });
    expect(await moveOf(id)).toBeNull();

    const view = await moves.requestMove(id, b.nodeId, OWNER, { port: 27101 });
    expect(view.port).toBe(27101);
    // Kept for it on the target while it moves.
    const ports = await import("@/lib/services/port-check.service");
    expect(await ports.findPortUse({ ports: [27101], host: b.nodeId, quick: true })).toMatchObject({ by: "server" });
    const move = await finished(id);
    expect(move).toMatchObject({ state: "moved", port: 27101, previousPort: 25565, previousRoute: { name: "lobby" } });
    expect(move.route ?? null).toBeNull();
    const server = (await ServerModel.findById(id).lean())!;
    expect(server).toMatchObject({ host: b.nodeId, port: 27101, status: "running" });
    expect(server.route ?? null).toBeNull();
    expect(server.routeKey).toBeUndefined();
    const container = b.fake.containers.get(server.containerId!)!;
    expect(container.ports).toContain(27101);
    expect(container.spec.routing).toBeUndefined();
    expect(wished(a)).toEqual([]);

    // A server of its own port keeps one on a host with a domain: never 25565, the router's there.
    const plain = await serverOn(b);
    await ServerModel.updateOne({ _id: plain.id }, { $set: { port: 25565 } });
    await expect(moves.requestMove(plain.id, a.nodeId, OWNER)).rejects.toMatchObject({ code: "PORT_IN_USE" });
    await moves.requestMove(plain.id, a.nodeId, OWNER, { port: 27102 });
    expect((await finished(plain.id)).state).toBe("moved");
    const there = (await ServerModel.findById(plain.id).lean())!;
    expect(there).toMatchObject({ host: a.nodeId, port: 27102 });
    expect(there.route ?? null).toBeNull();
  }, 60_000);

  it("puts route and wishes back when the move goes back or the start on the target fails", async () => {
    const placing = gate();
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", waitsAt("placeReceived", placing));
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    b.comesUp = false;
    const { id } = await serverByName(a, "lobby", { running: true });
    await sync.syncRoutes(a.nodeId);

    await moves.requestMove(id, b.nodeId, OWNER);
    await placing.reached;
    // Switched, but it may still come back: its name and its place stay its own on the source.
    expect(wished(a)).toEqual([]);
    expect(await serverRouting.isRouteNameFree(a.nodeId, "lobby")).toBe(false);
    await expect(domains.setPlayersDomain(a.nodeId, null, OWNER)).rejects.toMatchObject({ code: "ROUTED_SERVERS" });
    placing.open();

    const failed = await finished(id);
    expect(failed).toMatchObject({ state: "failed", errorCode: "MOVE_NOT_READY" });
    const back = (await ServerModel.findById(id).lean())!;
    expect(back).toMatchObject({ host: a.nodeId, route: { name: "lobby" }, routeKey: `${a.nodeId}:lobby`, port: 25565 });
    expect(back.move).toBeFalsy();
    expect(wished(a)).toEqual([`lobby>${id}`]);
    expect(wished(b)).toEqual([]);
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");

    // Moved, then back to the state before the move.
    b.comesUp = true;
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    expect(wished(b)).toEqual([`lobby>${id}`]);
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: a.nodeId,
      route: { name: "lobby" },
      routeKey: `${a.nodeId}:lobby`,
      status: "running",
    });
    expect(wished(a)).toEqual([`lobby>${id}`]);
    expect(wished(b)).toEqual([]);
  }, 90_000);

  it("puts its route back when a move that gave it a port fails, or goes back", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    b.comesUp = false;
    const { id } = await serverByName(a, "lobby", { running: true });

    await moves.requestMove(id, b.nodeId, OWNER, { port: 27110 });
    expect((await finished(id)).state).toBe("failed");
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: a.nodeId,
      route: { name: "lobby" },
      routeKey: `${a.nodeId}:lobby`,
      port: 25565,
    });
    expect(wished(a)).toEqual([`lobby>${id}`]);

    b.comesUp = true;
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27111 });
    expect((await finished(id)).state).toBe("moved");
    expect(wished(a)).toEqual([]);
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: a.nodeId,
      route: { name: "lobby" },
      routeKey: `${a.nodeId}:lobby`,
      port: 25565,
    });
    expect(wished(a)).toEqual([`lobby>${id}`]);
  }, 90_000);

  it("goes back to what the move record says after the server was switched to a name on the target (B1)", async () => {
    // Alpha's survival is routed on node-a. Beta's server moved from node-a to
    // node-b on its own port, and was switched to survival there once the move
    // gave up its mark.
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const alpha = await serverByName(a, "survival", { projectKey: "other" });
    const { id, server } = await serverOn(a);
    await sync.syncRoutes(a.nodeId);
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await serverRouting.setServerRouting(id, { mode: "routed", name: "survival" }, OWNER);
    expect(wished(b)).toEqual([`survival>${id}`]);

    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");

    // Its own port on the source, and neither the target's name nor its routeKey.
    const back = (await ServerModel.findById(id).lean())!;
    expect(back).toMatchObject({ host: a.nodeId, port: server.port });
    expect(back.route ?? null).toBeNull();
    expect(back.routeKey).toBeUndefined();
    expect(back.move).toBeFalsy();
    expect(wished(b)).toEqual([]);
    // Alpha kept its hostname all along.
    expect(a.fake.routing.applied.map((w) => w.routes.map((r) => `${r.name}>${r.server.id}`))).toEqual(
      a.fake.routing.applied.map(() => [`survival>${alpha.id}`]),
    );
  }, 60_000);

  it("does not go back while its name on the source is another server's since, or the source routes no more", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");

    // Its name on the source is given up once the move ended: held for its
    // project (#94), so another server of the project may take it.
    const thief = await serverOn(a, { projectKey: "proj" });
    await serverRouting.setServerRouting(thief.id, { mode: "routed", name: "lobby" }, OWNER);
    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({
      statusCode: 409,
      code: "ROUTE_NAME_TAKEN",
    });
    expect((await moveOf(id))?.state).toBe("moved");
    const stays = (await ServerModel.findById(id).lean())!;
    expect(stays).toMatchObject({ host: b.nodeId, route: { name: "lobby" }, routeKey: `${b.nodeId}:lobby` });
    expect(stays.move).toBeFalsy();

    await serverRouting.setServerRouting(thief.id, { mode: "port", port: 27120 }, OWNER);
    await withDomain(a, null);
    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({ code: "ROUTING_OFF" });
    expect((await moveOf(id))?.state).toBe("moved");

    await withDomain(a, "a.example.com");
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, routeKey: `${a.nodeId}:lobby` });
  }, 60_000);

  it("keeps the name it had on the target for a going back an admin gives up, and puts it back there", async () => {
    const a = await nodeRunning("node-a", flaky("restoreAside").tamper);
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    // Renamed on the target once the move ended.
    await serverRouting.setServerRouting(id, { mode: "routed", name: "hub" }, OWNER);

    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && !!now.error;
    });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, routeKey: `${a.nodeId}:lobby` });
    expect(await serverRouting.isRouteNameFree(b.nodeId, "hub")).toBe(false);

    await moves.giveUpMove(id, await nodesAdmin());
    const after = (await ServerModel.findById(id).lean())!;
    expect(after).toMatchObject({ host: b.nodeId, route: { name: "hub" }, routeKey: `${b.nodeId}:hub`, port: 25565 });
    expect(after.move).toBeFalsy();
    expect(wished(b)).toEqual([`hub>${id}`]);
    expect(wished(a)).toEqual([]);
  }, 60_000);

  /** A going back of a server reached by name, stuck at putting the source's folder back. */
  async function stuckGoingBack(tamperA: (host: Host) => Host = (h) => h) {
    const restore = flaky("restoreAside");
    const a = await nodeRunning("node-a", (host) => tamperA(restore.tamper(host)));
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id, server } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && !!now.error;
    });
    expect((await moveOf(id))!.step).toBe("revertRestoring");
    return { a, b, id, server, moveId: move._id.toString(), restore };
  }

  /** A given-up going back ended as moved: on the target, with its folder there; only the source's copy aside. */
  async function endedOnTarget(given: Awaited<ReturnType<typeof stuckGoingBack>>) {
    const { a, b, id, server, moveId } = given;
    const ended = (await moveOf(id))!;
    expect(ended).toMatchObject({ state: "moved", step: "done", asideOnTarget: false });
    expect(ended.givenUpBy).toBeDefined();
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: b.nodeId,
      route: { name: "lobby" },
      routeKey: `${b.nodeId}:lobby`,
    });
    expect((await ServerModel.findById(id).lean())?.move).toBeFalsy();
    expect(await exists(path.join(serversDir(b), `proj-${server.identifier}`))).toBe(true);
    expect(await exists(leftDir(b, moveId))).toBe(false);
    expect(await exists(leftDir(a, moveId))).toBe(true);
    // It ended as it was before going back: no new address for the players.
    const logged = await ProjectLogModel.findOne({ action: "SERVER_MOVED", "details.result": "givenUp" }).lean();
    expect(logged?.details).toBeDefined();
    expect(logged?.details).not.toHaveProperty("addressBefore");
  }

  it("ends a going back an admin gives up before it sends the routes: the minute's settling cannot take it over (I3)", async () => {
    const given = await stuckGoingBack();
    const { b, id, restore } = given;
    // Node-b's routes are slow to go out: the give-up waits there.
    const chain = globalThis.__aetheraRoutesSync!.chain;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    chain.set(b.nodeId, held);
    try {
      const givingUp = moves.giveUpMove(id, await nodesAdmin());
      await until(() => chain.get(b.nodeId) !== held);
      // The minute's settling comes meanwhile, and going back would work now.
      restore.state.failing = false;
      await moves.settleMoves();
      await moves.settleMoves();
      release();
      expect(await givingUp).toMatchObject({ state: "moved" });
    } finally {
      release();
    }
    await endedOnTarget(given);
    expect(wished(b)).toEqual([`lobby>${id}`]);
  }, 60_000);

  it("is never taken over by the minute's settling while an admin gives it up (I3)", async () => {
    // The give-up sets the source's folder aside again, slowly.
    let slow: ReturnType<typeof gate> | null = null;
    const given = await stuckGoingBack((host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        setAside: async (...args: Parameters<Host["transfer"]["setAside"]>) => {
          await slow?.pass();
          return host.transfer.setAside(...args);
        },
      },
    }));
    const { id, restore } = given;
    const at = (slow = gate());
    const givingUp = moves.giveUpMove(id, await nodesAdmin());
    await at.reached;
    restore.state.failing = false;
    await moves.settleMoves();
    await moves.settleMoves();
    at.open();
    expect(await givingUp).toMatchObject({ state: "moved" });
    await endedOnTarget(given);
  }, 60_000);

  it("waits for a try of going back that runs when an admin gives it up, then undoes it (I3)", async () => {
    // The settling's next try puts the source's folder back, slowly.
    let slow: ReturnType<typeof gate> | null = null;
    const given = await stuckGoingBack((host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        restoreAside: async (...args: Parameters<Host["transfer"]["restoreAside"]>) => {
          await slow?.pass();
          return host.transfer.restoreAside(...args);
        },
      },
    }));
    const { a, id, server, restore } = given;
    const at = (slow = gate());
    restore.state.failing = false;
    await at.reached;
    const admin = await nodesAdmin();
    try {
      // Answered at once (#93): it ends once the try has ended, and the page says so meanwhile.
      const answer = await Promise.race([
        moves.giveUpMove(id, admin),
        new Promise((resolve) => setTimeout(() => resolve("still waiting for the try"), 5_000)),
      ]);
      expect(answer).toMatchObject({ state: "reverting", givingUp: true, canGiveUp: false });
      expect((await moveOf(id))?.driver).toMatch(/^given-up-/);
      // Asked again meanwhile: the same give-up goes on.
      expect(await moves.giveUpMove(id, admin)).toMatchObject({ state: "reverting", givingUp: true });
    } finally {
      at.open();
    }
    await until(async () => (await moveOf(id))?.state === "moved");
    await moves.movesDriven(given.moveId);
    await until(async () => (await moves.moveView(id, admin))?.givingUp === false);
    await endedOnTarget(given);
    // The source's folder is set aside, not left in place for no server.
    expect(await exists(path.join(serversDir(a), `proj-${server.identifier}`))).toBe(false);
  }, 60_000);

  it("answers a second click with the current view while the first still holds the move after it ended (N4)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const moved = await finished(id);
    expect(moved.state).toBe("moved");
    const admin = await nodesAdmin();
    // Nothing to give up (it ended), but the first give-up has not let go yet.
    await expect(moves.giveUpMove(id, admin)).rejects.toMatchObject({ statusCode: 409 });
    const { givingUp } = await import("@/lib/services/server-move/state");
    givingUp().set(moved._id.toString(), "given-up-test-token");
    try {
      expect(await moves.giveUpMove(id, admin)).toMatchObject({ state: "moved" });
    } finally {
      givingUp().delete(moved._id.toString());
    }
  }, 60_000);

  /** A going back stuck as in stuckGoingBack, whose settling's next try puts the source's folder back slowly (at `gate`). */
  async function tryRunning() {
    let slow: ReturnType<typeof gate> | null = null;
    const given = await stuckGoingBack((host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        restoreAside: async (...args: Parameters<Host["transfer"]["restoreAside"]>) => {
          await slow?.pass();
          return host.transfer.restoreAside(...args);
        },
      },
    }));
    const at = (slow = gate());
    given.restore.state.failing = false;
    await at.reached;
    return { given, at };
  }

  it("is taken by one give-up only when two are asked at once: the second waits on the first (M5)", async () => {
    const { given, at } = await tryRunning();
    const { id } = given;
    const admin = await nodesAdmin();
    const take = ServerMoveModel.findOneAndUpdate.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let takes = 0;
    const spy = vi.spyOn(ServerMoveModel, "findOneAndUpdate").mockImplementation(((...args: unknown[]) => {
      const driver = (args[1] as { $set?: { driver?: unknown } } | undefined)?.$set?.driver;
      if (typeof driver === "string" && driver.startsWith("given-up-")) takes++;
      return take(...args);
    }) as never);
    try {
      const [first, second] = await Promise.all([moves.giveUpMove(id, admin), moves.giveUpMove(id, admin)]);
      expect(first).toMatchObject({ state: "reverting", givingUp: true, canGiveUp: false });
      expect(second).toMatchObject({ state: "reverting", givingUp: true, canGiveUp: false });
      expect(takes).toBe(1);
    } finally {
      spy.mockRestore();
      at.open();
    }
    await until(async () => (await moveOf(id))?.state === "moved");
    await moves.movesDriven(given.moveId);
    // Its audit entry is written after the end: once the give-up let go of the move.
    await until(async () => (await moves.moveView(id, admin))?.givingUp === false);
    await endedOnTarget(given);
  }, 60_000);

  it("says on the move when the give-up fails after its answer, and offers it again (M5)", async () => {
    const { given, at } = await tryRunning();
    const { id } = given;
    const admin = await nodesAdmin();
    const find = ServerMoveModel.findOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let failed = false;
    const spy = vi.spyOn(ServerMoveModel, "findOne").mockImplementation(((...args: unknown[]) => {
      const driver = (args[0] as { driver?: unknown } | undefined)?.driver;
      if (!failed && typeof driver === "string" && driver.startsWith("given-up-")) {
        failed = true;
        return Promise.reject(new Error("connection reset by the database"));
      }
      return find(...args);
    }) as never);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await moves.giveUpMove(id, admin)).toMatchObject({ givingUp: true });
    } finally {
      at.open();
    }
    const view = await until(async () => {
      const now = await moves.moveView(id, admin);
      return now?.errorCode === "GIVE_UP_FAILED" && !now.givingUp ? now : null;
    });
    spy.mockRestore();
    expect(failed).toBe(true);
    expect(view).toMatchObject({ state: "reverting", canGiveUp: true });
    expect(view.error).toMatch(/connection reset by the database/);
    // Given up again, it ends.
    await moves.giveUpMove(id, admin);
    await until(async () => (await moveOf(id))?.state === "moved");
    await moves.movesDriven(given.moveId);
    await until(async () => (await moves.moveView(id, admin))?.givingUp === false);
    await endedOnTarget(given);
  }, 60_000);

  it("decides on what the try it waited for left: a folder that try set aside on the target is left there, no hint of one gone (#93)", async () => {
    const aside = flaky("setAside");
    aside.state.failing = false;
    let slow: ReturnType<typeof gate> | null = null;
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => {
      const flakyHost = aside.tamper(host);
      return {
        ...flakyHost,
        transfer: {
          ...flakyHost.transfer,
          setAside: async (...args: Parameters<Host["transfer"]["setAside"]>) => {
            await slow?.pass();
            return flakyHost.transfer.setAside(...args);
          },
        },
      };
    });
    const { id, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    const moveId = move._id.toString();
    // Going back is back on node-a, and stops at setting node-b's folder aside.
    aside.state.failing = true;
    await moves.revertMove(id, OWNER, { understood: true });
    await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && !!now.error;
    });
    expect((await moveOf(id))!.step).toBe("revertSettingAside");

    // The settling's next try sets it aside, slowly; an admin gives up meanwhile.
    const at = (slow = gate());
    aside.state.failing = false;
    await at.reached;
    const givingUp = moves.giveUpMove(id, await nodesAdmin());
    await until(async () => !!(await moveOf(id))?.driver?.startsWith("given-up-"));
    at.open();
    await givingUp;
    await until(async () => (await moveOf(id))?.state === "reverted");
    await moves.movesDriven(moveId);

    // The try set node-b's folder aside: that is what is left there, counted, with no folder to remove by hand.
    expect(await exists(leftDir(b, moveId))).toBe(true);
    expect(await exists(path.join(serversDir(b), `proj-${server.identifier}`))).toBe(false);
    const ended = (await moveOf(id))!;
    expect(ended).toMatchObject({ state: "reverted", asideOnTarget: true, errorCode: "MOVE_GIVEN_UP" });
    expect(ended.givenUp).toBeFalsy();
    expect(ended.leftBytes).toBeGreaterThan(0);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ givenUp: null, left: { host: { id: b.nodeId } } });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId });
  }, 60_000);

  it("holds the source's name for its project when a give-up puts it back on the target, also once the move's own hold ended (#116)", async () => {
    const given = await stuckGoingBack();
    const { a, id } = given;
    // The move's own hold of node-a's name has ended: the give-up's is the only one.
    const { RouteHoldModel } = await import("@/lib/db/models/route-hold");
    await RouteHoldModel.updateMany({}, { $set: { until: new Date(Date.now() - 60_000) } });

    await moves.giveUpMove(id, await nodesAdmin());
    await endedOnTarget(given);
    await expect(serverRouting.assertRouteNameFree(a.nodeId, "lobby", undefined, "other")).rejects.toMatchObject({
      statusCode: 409,
      code: "ROUTE_NAME_HELD",
    });
    expect(await serverRouting.isRouteNameFree(a.nodeId, "lobby", undefined, "proj")).toBe(true);
  }, 60_000);

  it("leaves a give-up a panel restart cut as it stood, to be given up again (I3)", async () => {
    const given = await stuckGoingBack();
    const { id, restore } = given;
    // A give-up took it, and the panel stopped before it ended.
    await ServerMoveModel.updateOne({ serverId: id }, { $set: { driver: "given-up-cut" } });
    moves.forgetMoveDriver();
    restore.state.failing = false;
    await moves.settleMoves();
    expect(await moveOf(id)).toMatchObject({ state: "reverting", step: "revertRestoring", driver: "given-up-cut" });
    expect(await moves.moveView(id, await nodesAdmin())).toMatchObject({ canGiveUp: true });

    await moves.giveUpMove(id, await nodesAdmin());
    await endedOnTarget(given);
  }, 60_000);

  /** The host routes 1000 servers (ROUTES_MAX) of another project. */
  async function routesFull(r: Running) {
    await ServerModel.insertMany(
      Array.from({ length: 1000 }, (_, i) => ({
        name: `s${i}`,
        projectKey: "big",
        identifier: `s${i}`,
        folderKey: `${r.nodeId}:big-s${i}`,
        host: r.nodeId,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "latest",
        port: 25565,
        memory: 512,
        status: "stopped",
        route: { name: `s${i}` },
        routeKey: `${r.nodeId}:s${i}`,
      })),
    );
  }

  it("refuses a move onto a host that routes 1000 servers (Review Focus 1)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    await routesFull(b);
    const { id } = await serverByName(a, "lobby");

    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 409, code: "ROUTES_FULL" });
    expect(await moveOf(id)).toBeNull();
    expect((await ServerModel.findById(id).lean())?.move ?? null).toBeNull();
  }, 60_000);

  it("does not go back to a source that routes 1000 servers since (ROUTES_FULL)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await routesFull(a);

    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({
      statusCode: 409,
      code: "ROUTES_FULL",
    });
    expect((await moveOf(id))?.state).toBe("moved");
    const stays = (await ServerModel.findById(id).lean())!;
    expect(stays).toMatchObject({ host: b.nodeId, routeKey: `${b.nodeId}:lobby` });
    expect(stays.move).toBeFalsy();
  }, 60_000);

  it("skips a routed server when emptying a host onto one that routes 1000 servers (ROUTES_FULL)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    await routesFull(b);
    const routed = await serverByName(a, "lobby");

    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done", 30_000);
    const view = (await empty.emptyRunView(a.nodeId))!;
    expect(view.items.find((i) => i.id === routed.id)).toMatchObject({ state: "skipped", reasonCode: "ROUTES_FULL" });
    expect(await ServerModel.findById(routed.id).lean()).toMatchObject({ host: a.nodeId, routeKey: `${a.nodeId}:lobby` });
  }, 60_000);

  it("refuses moving a server with ENABLE_AUTOPAUSE to a node that hardens its servers' containers", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await ServerModel.updateOne({ _id: id }, { $set: { env: { ENABLE_AUTOPAUSE: "TRUE" } } });
    // What node-b's runner said when it connected, then: it hardens.
    await until(async () => typeof (await NodeModel.findById(b.nodeId).lean())?.serverHardening === "boolean");
    await NodeModel.updateOne({ _id: b.nodeId }, { $set: { serverHardening: true } });

    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: "AUTOPAUSE_HARDENED",
    });
    expect(await moveOf(id)).toBeNull();

    // Without the key it moves.
    await ServerModel.updateOne({ _id: id }, { $set: { env: {} } });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
  }, 60_000);

  /** `count` servers of `projectKey` reached by name on the host. */
  async function namesOf(r: Running, projectKey: string, count: number) {
    await ServerModel.insertMany(
      Array.from({ length: count }, (_, i) => ({
        name: `q${i}`,
        projectKey,
        identifier: `q${i}`,
        folderKey: `${r.nodeId}:${projectKey}-q${i}`,
        host: r.nodeId,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "latest",
        port: 25565,
        memory: 512,
        status: "stopped",
        route: { name: `q${i}` },
        routeKey: `${r.nodeId}:q${i}`,
      })),
    );
  }

  it("refuses a move that would give its project more names on the target than the quota (409 ROUTE_QUOTA, #94)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    await namesOf(b, "proj", 20);
    const { id } = await serverByName(a, "lobby");

    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({ statusCode: 409, code: "ROUTE_QUOTA", limit: 20 });
    expect(await moveOf(id)).toBeNull();
    expect((await ServerModel.findById(id).lean())?.move ?? null).toBeNull();

    // Another project's names there do not count.
    await ServerModel.updateMany({ host: b.nodeId }, { $set: { projectKey: "other" } });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
  }, 60_000);

  it("holds the name a moved server left on the source for its project: another project gets ROUTE_NAME_HELD, going back passes (#94)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");

    expect(await serverRouting.isRouteNameFree(a.nodeId, "lobby", undefined, "other")).toBe(false);
    expect(await serverRouting.isRouteNameFree(a.nodeId, "lobby", undefined, "proj")).toBe(true);
    await expect(serverRouting.assertRouteNameFree(a.nodeId, "lobby", undefined, "other")).rejects.toMatchObject({
      statusCode: 409,
      code: "ROUTE_NAME_HELD",
    });
    // Another project's server cannot be moved onto it there either (who may move it is the caller's business).
    const theirs = await serverByName(b, "lobby2", { projectKey: "other" });
    await expect(moves.beginMove(theirs.id, a.nodeId, OWNER, { route: { name: "lobby" } })).rejects.toMatchObject({
      code: "ROUTE_NAME_HELD",
    });
    expect(await moveOf(theirs.id)).toBeNull();

    // Its own project goes back to it.
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, route: { name: "lobby" } });
    // The name it had on the target is held there for it now.
    expect(await serverRouting.isRouteNameFree(b.nodeId, "lobby", undefined, "other")).toBe(false);
  }, 90_000);

  it("skips a routed server when emptying a host onto one where the name is held for another project, or its project is at the quota (#94)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { RouteHoldModel } = await import("@/lib/db/models/route-hold");
    await RouteHoldModel.create({ host: b.nodeId, name: "lobby", projectKey: "other", until: new Date(Date.now() + 3600_000) });
    await namesOf(b, "proj", 20);
    const held = await serverByName(a, "lobby");
    const full = await serverByName(a, "arena");

    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done", 30_000);
    const view = (await empty.emptyRunView(a.nodeId))!;
    expect(view.items.find((i) => i.id === held.id)).toMatchObject({ state: "skipped", reasonCode: "ROUTE_NAME_HELD" });
    expect(view.items.find((i) => i.id === held.id)?.reasonParams).toMatchObject({ name: "lobby" });
    expect(view.items.find((i) => i.id === full.id)).toMatchObject({ state: "skipped", reasonCode: "ROUTE_QUOTA" });
    expect(view.items.find((i) => i.id === full.id)?.reasonParams).toMatchObject({ limit: 20 });
    expect(await ServerModel.findById(held.id).lean()).toMatchObject({ host: a.nodeId, routeKey: `${a.nodeId}:lobby` });
  }, 60_000);

  it("that fails before its record was switched holds no name: the server kept its own, and never had the target's (#94 B-M3)", async () => {
    const { RouteHoldModel } = await import("@/lib/db/models/route-hold");
    // The server's mark goes while the target's copy is checked: the switch finds it gone.
    const lose = { id: "" };
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      transfer: {
        ...host.transfer,
        listReceived: async (...args: unknown[]) => {
          const got = await (host.transfer.listReceived as (...a: unknown[]) => Promise<unknown>)(...args);
          if (lose.id) {
            await ServerModel.updateOne({ _id: lose.id }, { $unset: { move: 1 } });
            lose.id = "";
          }
          return got;
        },
      } as Host["transfer"],
    }));
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    lose.id = id;

    await moves.requestMove(id, b.nodeId, OWNER);
    expect(await finished(id)).toMatchObject({ state: "failed", step: "switching" });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, route: { name: "lobby" } });
    expect(await RouteHoldModel.find({}).lean()).toEqual([]);
    expect(await serverRouting.isRouteNameFree(b.nodeId, "lobby", undefined, "other")).toBe(true);
  }, 60_000);

  it("that goes back after its switch holds the target's name it had there, and not its own on the source (#94 B-M3)", async () => {
    const { RouteHoldModel } = await import("@/lib/db/models/route-hold");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    b.comesUp = false;
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby", { running: true });

    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("failed");
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, route: { name: "lobby" } });
    expect(await RouteHoldModel.find({}).select("host name projectKey -_id").lean()).toEqual([
      { host: b.nodeId, name: "lobby", projectKey: "proj" },
    ]);
  }, 60_000);

  it("holds the name it had on the target for its project when an admin gives up a going back that is on the source (#94 B-M4)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id, server } = await serverByName(a, "lobby");
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    // Renamed on the target: "hub" is held by nothing but the going back.
    await serverRouting.setServerRouting(id, { mode: "routed", name: "hub" }, OWNER);
    // Its folder there lost the move's mark: going back stops at setting it aside.
    await rm(path.join(serversDir(b), `proj-${server.identifier}`, MARKER));
    await moves.revertMove(id, OWNER, { understood: true });
    const stalled = await until(async () => {
      const now = await moveOf(id);
      return now?.state === "reverting" && now.error ? now : null;
    });
    expect(stalled.step).toBe("revertSettingAside");

    await moves.giveUpMove(id, await nodesAdmin());
    expect((await moveOf(id))?.state).toBe("reverted");
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, route: { name: "lobby" } });
    await expect(serverRouting.assertRouteNameFree(b.nodeId, "hub", undefined, "other")).rejects.toMatchObject({
      statusCode: 409,
      code: "ROUTE_NAME_HELD",
    });
    expect(await serverRouting.isRouteNameFree(b.nodeId, "hub", undefined, "proj")).toBe(true);
  }, 60_000);

  it("refuses a move at once for a server whose PROXY kind it cannot tell, not after it is copied (#93, N3)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await ServerModel.updateOne(
      { _id: id },
      { $set: { serverType: "modrinth", resolvedLoader: "something-else", proxySetUp: "paper", proxyStillOn: ["fabric"] } },
    );
    await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: "PROXY_KIND_UNKNOWN",
    });
    expect(await moveOf(id)).toBeFalsy();
  }, 60_000);

  it("refuses moving a server with PROXY set up to a node whose runner speaks protocol 2", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    // Once reached by name on node-a, now by its own port: node-a may have set its PROXY switch.
    const { id } = await serverOn(a, { running: true });
    await ServerModel.updateOne({ _id: id }, { $set: { proxySetUp: "paper" } });

    const facts = runnerSupport.runnerFactsOf(b.nodeId)!;
    b.away = true;
    try {
      runnerSupport.noteRunner(b.nodeId, { ...facts, protocol: 2 });
      await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({
        statusCode: 409,
        code: "ROUTING_NEEDS_UPDATE",
      });
    } finally {
      runnerSupport.noteRunner(b.nodeId, facts);
      b.away = false;
    }
    expect(await moveOf(id)).toBeNull();

    // A runner that can: its first deploy on the target turns the switch off there.
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    const server = (await ServerModel.findById(id).lean())!;
    expect(b.fake.containers.get(server.containerId!)?.spec.proxyOff).toBe("paper");
    expect(server.proxySetUp).toBeUndefined();
  }, 60_000);

  it("refuses moving a server with a PROXY kind still owed to a node whose runner speaks protocol 2 (#93)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    // A deploy after a loader change failed once: Paper's switch may still be on in node-a's folder.
    const { id } = await serverOn(a, { running: true });
    await ServerModel.updateOne({ _id: id }, { $set: { proxyStillOn: ["paper"] } });

    const facts = runnerSupport.runnerFactsOf(b.nodeId)!;
    b.away = true;
    try {
      runnerSupport.noteRunner(b.nodeId, { ...facts, protocol: 2 });
      await expect(moves.requestMove(id, b.nodeId, OWNER)).rejects.toMatchObject({
        statusCode: 409,
        code: "ROUTING_NEEDS_UPDATE",
      });
    } finally {
      runnerSupport.noteRunner(b.nodeId, facts);
      b.away = false;
    }
    expect(await moveOf(id)).toBeNull();

    // A runner that can: its first deploy on the target turns the switch off there, and it is known no more.
    await moves.requestMove(id, b.nodeId, OWNER);
    const done = await finished(id);
    expect(done.state).toBe("moved");
    expect(done.previousProxyStillOn).toEqual(["paper"]);
    const server = (await ServerModel.findById(id).lean())!;
    expect(b.fake.containers.get(server.containerId!)?.spec.proxyOff).toBe("paper");
    expect(server.proxyStillOn).toBeUndefined();

    // Going back owes it again: node-a's folder was not touched.
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    const back = (await ServerModel.findById(id).lean())!;
    expect(a.fake.containers.get(back.containerId!)?.spec.proxyOff).toBe("paper");
    expect(back.proxyStillOn).toBeUndefined();
  }, 60_000);

  it("owes the source's PROXY switch again after going back, for a later start on its own port (I1)", async () => {
    const servers = await import("@/lib/services/server.service");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    // Started once by name as Paper: node-a's folder has its PROXY switch on.
    const { id } = await serverByName(a, "lobby", { running: true, serverType: "paper" });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ route: { proxy: "paper" }, proxySetUp: "paper" });

    // On node-b, which has no domain, on a port of its own: its first deploy turns the switch off there.
    await moves.requestMove(id, b.nodeId, OWNER, { port: 27300 });
    expect((await finished(id)).state).toBe("moved");
    const onB = (await ServerModel.findById(id).lean())!;
    expect(b.fake.containers.get(onB.containerId!)?.spec.proxyOff).toBe("paper");
    expect(onB.proxySetUp).toBeUndefined();
    await servers.stopServer(id, OWNER);

    // Going back puts it on node-a's folder, whose switch is still on.
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: a.nodeId,
      route: { name: "lobby" },
      status: "stopped",
      proxySetUp: "paper",
    });

    // Switched to its own port there and started: the deploy turns the switch off.
    await serverRouting.setServerRouting(id, { mode: "port", port: 27301 }, OWNER);
    await servers.startServer(id, OWNER);
    const own = (await ServerModel.findById(id).lean())!;
    const container = a.fake.containers.get(own.containerId!)!;
    expect(container.ports).toContain(27301);
    expect(container.spec.routing).toBeUndefined();
    expect(container.spec.proxyOff).toBe("paper");
    expect(own.proxySetUp).toBeUndefined();
  }, 60_000);

  it("owes the source's PROXY switch again when going back starts it there on its own port (I1)", async () => {
    const servers = await import("@/lib/services/server.service");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    const { id } = await serverByName(a, "lobby", { running: true, serverType: "paper" });
    await servers.stopServer(id, OWNER);
    // On its own port since, not started: it still owes node-a's folder the switch's turning off.
    await serverRouting.setServerRouting(id, { mode: "port", port: 27310 }, OWNER);
    expect(await ServerModel.findById(id).lean()).toMatchObject({ port: 27310, proxySetUp: "paper" });

    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await servers.startServer(id, OWNER);
    const onB = (await ServerModel.findById(id).lean())!;
    expect(b.fake.containers.get(onB.containerId!)?.spec.proxyOff).toBe("paper");
    expect(onB.proxySetUp).toBeUndefined();

    // Going back starts it on node-a's folder, whose switch is still on: a runner there that cannot turn it off is refused.
    const facts = runnerSupport.runnerFactsOf(a.nodeId)!;
    a.away = true;
    try {
      runnerSupport.noteRunner(a.nodeId, { ...facts, protocol: 2 });
      await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({
        statusCode: 409,
        code: "ROUTING_NEEDS_UPDATE",
      });
    } finally {
      runnerSupport.noteRunner(a.nodeId, facts);
      a.away = false;
    }
    expect((await moveOf(id))?.state).toBe("moved");

    // Going back while it runs starts it on node-a, over that folder.
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    const back = (await ServerModel.findById(id).lean())!;
    expect(back).toMatchObject({ host: a.nodeId, port: 27310, status: "running" });
    const container = a.fake.containers.get(back.containerId!)!;
    expect(container.ports).toContain(27310);
    expect(container.spec.proxyOff).toBe("paper");
    expect(back.proxySetUp).toBeUndefined();
  }, 60_000);

  /**
   * Holds the server-names lock of node-a until `open`; `asked` ends once a
   * change waits behind it.
   */
  async function namesBusy(r: Running) {
    const locks = (globalThis as { __aetheraServerNameLocks?: Map<string, Promise<unknown>> })
      .__aetheraServerNameLocks!;
    const { withServerNamesLock } = await import("@/lib/services/server-folders.service");
    const busy = gate();
    const holding = withServerNamesLock(r.nodeId, () => busy.pass());
    const held = locks.get(r.nodeId);
    return {
      asked: () => until(() => locks.get(r.nodeId) !== held),
      open: async () => {
        busy.open();
        await holding;
      },
    };
  }

  const settled = <T,>(work: Promise<T>) =>
    work.then(
      (value) => ({ ok: true as const, value }),
      (err: unknown) => ({ ok: false as const, err }),
    );

  it("checks a rename on the host the server is on once it has the lock, not where it was asked (I2)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "alpha");
    const victim = await serverByName(b, "gamma", { projectKey: "other" });
    // Node-a's names are busy for a while (a create there, say): the rename waits for them.
    const names = await namesBusy(a);
    const renaming = settled(serverRouting.setServerRouting(id, { mode: "routed", name: "gamma" }, OWNER));
    await names.asked();
    // Meanwhile the server moves to node-b, keeping its name.
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await names.open();

    expect(await renaming).toMatchObject({ ok: false, err: { statusCode: 409, code: "SERVER_MOVING" } });
    expect(await ServerModel.findById(id).lean()).toMatchObject({
      host: b.nodeId,
      route: { name: "alpha" },
      routeKey: `${b.nodeId}:alpha`,
    });
    expect((await sync.wishFor(b.nodeId)).routes.map((r) => `${r.name}>${r.server.id}`)).toEqual([
      `alpha>${id}`,
      `gamma>${victim.id}`,
    ]);
    // Asked again, it is checked on node-b, where the name is another's.
    await expect(serverRouting.setServerRouting(id, { mode: "routed", name: "gamma" }, OWNER)).rejects.toMatchObject({
      code: "ROUTE_NAME_TAKEN",
    });
  }, 60_000);

  it("checks a switch to a port on the host the server is on once it has the lock (I2)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "alpha");
    const holder = await serverOn(b, { projectKey: "other" });
    const names = await namesBusy(a);
    const switching = settled(serverRouting.setServerRouting(id, { mode: "port", port: holder.server.port }, OWNER));
    await names.asked();
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await names.open();

    expect(await switching).toMatchObject({ ok: false, err: { statusCode: 409, code: "SERVER_MOVING" } });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: b.nodeId, route: { name: "alpha" }, port: 25565 });
  }, 60_000);

  it("checks a new port on the host the server is on once it has the lock (M3)", async () => {
    const servers = await import("@/lib/services/server.service");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, server } = await serverOn(a);
    const holder = await serverOn(b, { projectKey: "other" });
    const names = await namesBusy(a);
    const changing = settled(servers.updateServer(id, { port: holder.server.port }));
    await names.asked();
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await names.open();

    expect(await changing).toMatchObject({ ok: false, err: { statusCode: 409, code: "SERVER_MOVING" } });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: b.nodeId, port: server.port });
    // Asked again, it is checked on node-b, where the port is another's.
    await expect(servers.updateServer(id, { port: holder.server.port })).rejects.toMatchObject({ code: "PORT_IN_USE" });
  }, 60_000);

  it("keeps 25565 on the source for a server of its own port that a move may bring back, and never goes back to it once the source routes", async () => {
    const servers = await import("@/lib/services/server.service");
    const placing = gate();
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", waitsAt("placeReceived", placing));
    b.comesUp = false;
    const { id } = await serverOn(a);
    await ServerModel.updateOne({ _id: id }, { $set: { port: 25565 } });
    await servers.startServer(id, OWNER);

    await moves.requestMove(id, b.nodeId, OWNER);
    await placing.reached;
    // Switched to node-b, but it may still come back to node-a with 25565: no router may take it there meanwhile.
    await expect(domains.setPlayersDomain(a.nodeId, "a.example.com", OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
    });
    placing.open();
    expect(await finished(id)).toMatchObject({ state: "failed", errorCode: "MOVE_NOT_READY" });
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: a.nodeId, port: 25565 });
    await until(async () => (await ServerModel.findById(id).lean())?.status === "running");

    // Moved for good: node-a may route then, and going back to 25565 there is refused.
    b.comesUp = true;
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    await domains.setPlayersDomain(a.nodeId, "a.example.com", OWNER);
    await expect(moves.revertMove(id, OWNER, { understood: true })).rejects.toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
    });
    expect((await moveOf(id))?.state).toBe("moved");
    expect(await ServerModel.findById(id).lean()).toMatchObject({ host: b.nodeId, port: 25565 });
  }, 60_000);

  it("writes down what players typed before a move or a going back, and type after it (M1)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const { id } = await serverByName(a, "lobby");
    // Written right after the move's end.
    const entry = (result: string) =>
      until(
        async () =>
          (await ProjectLogModel.findOne({ action: "SERVER_MOVED", "details.serverId": id, "details.result": result }).lean())
            ?.details,
      );

    await moves.requestMove(id, b.nodeId, OWNER, { route: { name: "hub" } });
    expect((await finished(id)).state).toBe("moved");
    expect(await entry("moved")).toMatchObject({ addressBefore: "lobby.a.example.com", addressAfter: "hub.b.example.com" });

    // Renamed on the target since: going back changes that address back to the source's.
    await serverRouting.setServerRouting(id, { mode: "routed", name: "arena" }, OWNER);
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    expect(await entry("reverted")).toMatchObject({ addressBefore: "arena.b.example.com", addressAfter: "lobby.a.example.com" });
  }, 60_000);

  it("shows the new address in the move view before the move", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const c = await nodeRunning("node-c");
    await withDomain(a, "a.example.com", "10.1.0.1");
    await withDomain(b, "b.example.com", "10.1.0.2");
    await NodeModel.updateOne({ _id: c.nodeId }, { $set: { address: "10.1.0.3" } });
    const { id } = await serverByName(a, "lobby");
    const plain = await serverOn(a);

    expect(await moves.movePreview(id, b.nodeId, OWNER)).toEqual({
      address: { before: "lobby.a.example.com", after: "lobby.b.example.com" },
      target: { routing: "on", nameTaken: false },
    });
    await serverByName(b, "lobby", { projectKey: "other" });
    expect((await moves.movePreview(id, b.nodeId, OWNER)).target).toEqual({ routing: "on", nameTaken: true });
    expect(await moves.movePreview(id, b.nodeId, OWNER, { name: "Hub" })).toEqual({
      address: { before: "lobby.a.example.com", after: "hub.b.example.com" },
      target: { routing: "on", nameTaken: false },
    });
    // No domain there: its own port, once one is given.
    expect(await moves.movePreview(id, c.nodeId, OWNER)).toEqual({
      address: { before: "lobby.a.example.com", after: null },
      target: { routing: "off", nameTaken: false },
    });
    expect((await moves.movePreview(id, c.nodeId, OWNER, { port: 27300 })).address.after).toBe("10.1.0.3:27300");
    expect((await moves.movePreview(plain.id, b.nodeId, OWNER)).address).toEqual({
      before: `10.1.0.1:${plain.server.port}`,
      after: `10.1.0.2:${plain.server.port}`,
    });
    await expect(moves.movePreview(id, b.nodeId, OWNER, { name: "-x" })).rejects.toMatchObject({ statusCode: 400 });

    // The move it starts says the same.
    const view = await moves.requestMove(id, b.nodeId, OWNER, { route: { name: "hub" } });
    expect(view).toMatchObject({
      state: "moving",
      address: { before: "lobby.a.example.com", after: "hub.b.example.com" },
      target: { routing: "on", nameTaken: false },
    });
    expect((await finished(id)).state).toBe("moved");
    expect((await moves.moveView(id, OWNER))?.address).toEqual({
      before: "lobby.a.example.com",
      after: "hub.b.example.com",
    });
  }, 60_000);

  it("skips a routed server whose name is taken on the target when emptying a host", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const c = await nodeRunning("node-c");
    await withDomain(a, "a.example.com");
    await withDomain(b, "b.example.com");
    const taken = await serverByName(a, "lobby");
    const free = await serverByName(a, "hub", { running: true });
    const plain = await serverOn(a);
    const holder = await serverByName(b, "lobby", { projectKey: "other" });

    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    const run = await until(async () => {
      const found = await HostEmptyRunModel.findOne({ from: a.nodeId }).lean();
      return found && found.state === "done" ? found : null;
    }, 30_000);
    expect(run.state).toBe("done");
    const view = (await empty.emptyRunView(a.nodeId))!;
    const item = (serverId: string) => view.items.find((i) => i.id === serverId);
    expect(item(taken.id)).toMatchObject({ state: "skipped", reasonCode: "ROUTE_NAME_TAKEN", reasonParams: { name: "lobby" } });
    expect(item(free.id)?.state).toBe("moved");
    expect(item(plain.id)?.state).toBe("moved");
    expect(await ServerModel.findById(free.id).lean()).toMatchObject({
      host: b.nodeId,
      route: { name: "hub" },
      routeKey: `${b.nodeId}:hub`,
      status: "running",
    });
    expect(wished(b)).toEqual([`hub>${free.id}`, `lobby>${holder.id}`]);
    expect(wished(a)).toEqual([`lobby>${taken.id}`]);

    // A target without a domain has no name for it, and the run picks no port.
    await empty.startHostEmptying(b.nodeId, c.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: b.nodeId }).lean())?.state === "done", 30_000);
    const second = (await empty.emptyRunView(b.nodeId))!;
    expect(second.items.find((i) => i.id === holder.id)).toMatchObject({ state: "skipped", reasonCode: "PORT_NEEDED" });
  }, 90_000);
});

// ---------------------------------------------------------------------------
// The follow-ups of #69
// ---------------------------------------------------------------------------

describe("the follow-ups of a move (#69)", () => {
  /** An archive made on `where` for the server, with its record, as a backup made there. */
  async function backupMadeOn(where: Running, serverId: string, name: string, sha256?: string) {
    const location = `${serverId}/${name}`;
    const bytes = Buffer.from(`made on the target ${name} `.repeat(800));
    await mkdir(path.join(backupsDir(where), serverId), { recursive: true });
    await writeFile(path.join(backupsDir(where), location), bytes);
    const backup = await BackupModel.create({
      serverId,
      name,
      filename: name,
      path: hosts.recordPath(where.nodeId, location),
      size: bytes.length,
      sha256: sha256 ?? createHash("sha256").update(bytes).digest("hex"),
      components: ["world"],
      status: "completed",
      strategy: "sync",
      createdBy: OWNER,
      host: where.nodeId,
    });
    return { id: backup._id.toString(), location, bytes };
  }

  /** A server moved from a to b, a backup made on b (and `also`), and gone back to a. */
  async function wentBackWithBackup(sha256?: string, also: string[] = []) {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect((await finished(id)).state).toBe("moved");
    const made = await backupMadeOn(b, id, "made-there.tar.gz", sha256);
    const others = [];
    for (const name of also) others.push(await backupMadeOn(b, id, name));
    await moves.revertMove(id, OWNER, { understood: true });
    expect((await finished(id)).state).toBe("reverted");
    return { a, b, id, made, others };
  }

  it("says how many bytes of its copy passed while it copies, of its files and its backups", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, dir } = await serverOn(a, { backups: 2 });
    await writeFile(path.join(dir, "world", "big.dat"), new Uint8Array(12 * 1024 * 1024).fill(7));
    let hold: () => void = () => {};
    const held = new Promise<void>((resolve) => (hold = resolve));
    let reached = false;
    onPiece = async (method, index, nodeId) => {
      if (method === "GET" && index === 1 && nodeId === b.nodeId) {
        reached = true;
        await held;
      }
    };
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      await until(() => reached);
      const move = (await moveOf(id))!;
      const total = move.listing!.bytes + move.backups.reduce((all, x) => all + (x.size ?? 0), 0);
      const view = await until(async () => {
        const now = await moves.moveView(id, OWNER);
        return now?.copy && now.copy.bytes > 0 ? now : null;
      });
      expect(view.copy!.total).toBe(total);
      // The panel may have read ahead of the target, never past the folder: its backups come after it.
      expect(view.copy!.bytes).toBeLessThanOrEqual(move.listing!.bytes);
      expect(view.copy!.bytes).toBeLessThan(total);
    } finally {
      onPiece = null;
      hold();
    }
    expect((await finished(id)).state).toBe("moved");
    expect((await moves.moveView(id, OWNER))?.copy).toBeNull();
  }, 60_000);

  it("offers a free port for a server a run skipped for its port, and moves it there with one the admin gives once the run ended", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const blocked = await serverOn(a);
    b.fake.listen(blocked.server.port);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    const ended = await until(async () => {
      const run = await HostEmptyRunModel.findOne({ from: a.nodeId }).sort({ createdAt: -1 }).lean();
      return run?.state === "done" ? run : null;
    }, 30_000);
    const item = (await empty.emptyRunView(a.nodeId))!.items[0];
    expect(item).toMatchObject({
      state: "skipped",
      reasonCode: "PORT_IN_USE",
      reasonParams: { port: blocked.server.port, kind: "game", free: blocked.server.port + 1 },
      canPickPort: true,
    });
    // A port taken on the target too is refused by the move, and it stays skipped.
    b.fake.listen(blocked.server.port + 7);
    await expect(empty.moveSkippedWithPort(a.nodeId, blocked.id, blocked.server.port + 7, OWNER)).rejects.toMatchObject({
      code: "PORT_IN_USE",
    });
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ state: "skipped", canPickPort: true });

    const asked = blocked.server.port + 9;
    // Confirmed only once it has ended: its copy waits here meanwhile (beh 10).
    let hold: () => void = () => {};
    const held = new Promise<void>((resolve) => (hold = resolve));
    let reached = false;
    onPiece = async (method, _index, nodeId) => {
      if (method === "GET" && nodeId === b.nodeId && !reached) {
        reached = true;
        await held;
      }
    };
    try {
      const moving = await empty.moveSkippedWithPort(a.nodeId, blocked.id, asked, OWNER);
      expect(moving.items[0]).toMatchObject({ state: "moving", canPickPort: false });
      await until(() => reached);
      expect((await empty.emptyRunView(a.nodeId))!.canConfirm).toBe(false);
      await expect(empty.confirmHostEmptying(a.nodeId, OWNER)).rejects.toMatchObject({ code: "EMPTY_ITEM_MOVING" });
    } finally {
      onPiece = null;
      hold();
    }
    await until(async () => (await empty.emptyRunView(a.nodeId))!.items[0].state === "moved", 30_000);
    const server = (await ServerModel.findById(blocked.id).lean())!;
    expect(server).toMatchObject({ host: b.nodeId, port: asked });
    expect((await moveOf(blocked.id))!.runId?.toString()).toBe(ended._id.toString());
    // Asked again: there is nothing to pick for any more.
    await expect(empty.moveSkippedWithPort(a.nodeId, blocked.id, asked + 1, OWNER)).rejects.toMatchObject({
      code: "EMPTY_NO_PORT_ITEM",
    });
    // The one confirmation covers it.
    expect((await empty.emptyRunView(a.nodeId))!.canConfirm).toBe(true);
    await empty.confirmHostEmptying(a.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findById(ended._id).lean())?.state === "confirmed", 30_000);
    expect(await moves.movesAwaitingConfirmation()).toBe(0);
  }, 120_000);

  it("refuses a port pick while the run goes on, and for a server it skipped for another reason", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const closed = await serverOn(a, { projectKey: "other" });
    await NodeModel.updateOne({ _id: b.nodeId }, { $set: { allowedProjects: ["proj"] } });
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done", 30_000);
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ reasonCode: "NODE_NOT_OPEN", canPickPort: false });
    await expect(empty.moveSkippedWithPort(a.nodeId, closed.id, 27001, OWNER)).rejects.toMatchObject({
      code: "EMPTY_NO_PORT_ITEM",
    });
    await expect(empty.moveSkippedWithPort(a.nodeId, closed.id, "27001", OWNER)).rejects.toMatchObject({ statusCode: 400 });
    expect((await ServerModel.findById(closed.id).lean())?.host).toBe(a.nodeId);
  }, 60_000);

  it("lists the backups made on the target after going back, and moves them to the source, checked, when asked", async () => {
    const { a, b, id, made } = await wentBackWithBackup();
    const view = (await moves.moveView(id, OWNER))!;
    expect(view.targetBackups).toMatchObject({
      items: [{ id: made.id, name: "made-there.tar.gz", size: made.bytes.length }],
      moving: false,
      canMoveBack: true,
      canKeep: true,
      failed: [],
    });
    // The move's own copies (gone back with it) are not among them.
    expect(view.targetBackups!.items).toHaveLength(1);

    await moves.moveTargetBackups(id, OWNER);
    await until(async () => (await BackupModel.findById(made.id).lean())?.host === a.nodeId);
    await until(async () => (await moves.moveView(id, OWNER))?.targetBackups === null);
    const record = (await BackupModel.findById(made.id).lean())!;
    expect(record.path).toBe(hosts.recordPath(a.nodeId, made.location));
    expect(await readFile(path.join(backupsDir(a), made.location))).toEqual(made.bytes);
    expect(await exists(path.join(backupsDir(b), made.location))).toBe(false);
    expect(await ProjectLogModel.findOne({ action: "SERVER_MOVE_BACKUPS_BACK" }).lean()).toMatchObject({
      details: { count: 1 },
    });
  }, 90_000);

  it("leaves a backup made on the target whose bytes are not the ones made where it is, saying why", async () => {
    const { b, id, made } = await wentBackWithBackup("0".repeat(64));
    await moves.moveTargetBackups(id, OWNER);
    const view = await until(async () => {
      const now = await moves.moveView(id, OWNER);
      return now?.targetBackups && !now.targetBackups.moving && now.targetBackups.failed.length ? now : null;
    });
    expect(view.targetBackups!.failed[0]).toMatchObject({ name: "made-there.tar.gz", error: expect.stringMatching(/checksum differs/) });
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: b.nodeId });
    expect(await readFile(path.join(backupsDir(b), made.location))).toEqual(made.bytes);
  }, 90_000);

  it("keeps the backups made on the target where they are when asked to, and lists them no more", async () => {
    const { b, id, made } = await wentBackWithBackup();
    const member = new mongoose.Types.ObjectId().toString();
    await expect(moves.keepTargetBackups(id, member)).rejects.toMatchObject({ statusCode: 403 });
    await moves.keepTargetBackups(id, OWNER);
    expect((await moves.moveView(id, OWNER))?.targetBackups).toBeNull();
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: b.nodeId });
    expect(await exists(path.join(backupsDir(b), made.location))).toBe(true);
    await expect(moves.moveTargetBackups(id, OWNER)).rejects.toMatchObject({ code: "NO_TARGET_BACKUPS" });
  }, 90_000);

  it("lets an admin of the nodes stop waiting for a host to set a folder aside: nothing is removed, and what stays is listed", async () => {
    const setAside = flaky("setAside");
    const a = await nodeRunning("node-a", setAside.tamper);
    const b = await nodeRunning("node-b");
    const { id, dir, server } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move).toMatchObject({ state: "moved", pending: ["setAside"] });
    const before = await treeOf(dir);
    const admin = await nodesAdmin();
    // Only for a host that cannot be reached.
    expect(await moves.moveView(id, admin)).toMatchObject({ canGiveUpWait: false });
    await expect(moves.giveUpWait(id, admin)).rejects.toMatchObject({ statusCode: 409 });

    await away(a);
    expect(await moves.moveView(id, OWNER)).toMatchObject({ canGiveUpWait: false });
    await expect(moves.giveUpWait(id, OWNER)).rejects.toMatchObject({ statusCode: 403 });
    expect(await moves.moveView(id, admin)).toMatchObject({ canGiveUpWait: true });
    const view = await moves.giveUpWait(id, admin);
    expect(view).toMatchObject({
      pending: [],
      canGiveUpWait: false,
      waitGivenUp: [{ cleanup: "setAside", host: { id: a.nodeId }, folder: `proj-${server.identifier}`, archives: [] }],
    });
    expect(await ProjectLogModel.findOne({ action: "SERVER_MOVE_WAIT_GIVEN_UP" }).lean()).toMatchObject({
      details: { cleanup: "setAside", hostId: a.nodeId },
    });

    // Back: the folder is where it was, as it was.
    setAside.state.failing = false;
    await back(a);
    await moves.settleMoves();
    expect(await treeOf(dir)).toEqual(before);
    expect(await exists(leftDir(a, move._id.toString()))).toBe(false);
    expect((await moveOf(id))!.pending).toEqual([]);
  }, 90_000);

  it("lists with the folder the copies of its backups a failed move left on a target it stopped waiting for", async () => {
    const setAside = flaky("setAside");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", setAside.tamper);
    b.comesUp = false;
    const { id, server, archives } = await serverOn(a, { running: true, backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    // It went back to its source; the target's folder could not be set aside there.
    expect(move).toMatchObject({ state: "failed", pending: ["setAsideOnTarget"] });
    expect(move.asideOnTarget).toBeFalsy();
    const folder = path.join(serversDir(b), `proj-${server.identifier}`);
    const copy = path.join(backupsDir(b), archives[0].location);
    expect(await exists(folder)).toBe(true);
    expect(await exists(copy)).toBe(true);

    await away(b);
    const admin = await nodesAdmin();
    const view = await moves.giveUpWait(id, admin);
    // No confirmation follows a failed move: what it left there is all listed.
    expect(view.waitGivenUp).toEqual([
      expect.objectContaining({
        cleanup: "setAsideOnTarget",
        host: expect.objectContaining({ id: b.nodeId }),
        folder: `proj-${server.identifier}`,
        archives: [move.backups[0].toPath],
      }),
    ]);
    expect(view).toMatchObject({ state: "failed", pending: [], canConfirm: false });

    // Back: nothing of it is removed or set aside there.
    setAside.state.failing = false;
    await back(b);
    await moves.settleMoves();
    expect(await exists(folder)).toBe(true);
    expect(await exists(copy)).toBe(true);
    expect(await noMoveFolders(b)).toEqual([]);
    expect((await moveOf(id))!.pending).toEqual([]);
  }, 90_000);

  it("leaves what an admin gave up waiting for also when a try of it was still waiting for the node", async () => {
    const setAside = flaky("setAside");
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", setAside.tamper);
    b.comesUp = false;
    const { id, server, archives } = await serverOn(a, { running: true, backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    expect(await finished(id)).toMatchObject({ state: "failed", pending: ["setAsideOnTarget"] });
    const folder = path.join(serversDir(b), `proj-${server.identifier}`);
    await away(b);

    // The last the panel heard of the node was a moment ago: a try is given to it, which it does not take any more.
    outbox.failOrders(b.nodeId, "The node cannot be reached");
    presence.touch(b.nodeId);
    const pass = moves.settleMoves();
    const waits = () =>
      outbox.pendingOrders(b.nodeId).some((o) => outbox.waitingOrderType(b.nodeId, o.id) === "transfer.setAside");
    await until(waits);
    presence.forget(b.nodeId);

    const view = await moves.giveUpWait(id, await nodesAdmin());
    expect(view.waitGivenUp).toMatchObject([{ cleanup: "setAsideOnTarget", folder: `proj-${server.identifier}` }]);

    setAside.state.failing = false;
    await back(b);
    await pass;
    await moves.settleMoves();
    expect(await exists(folder)).toBe(true);
    expect(await exists(path.join(backupsDir(b), archives[0].location))).toBe(true);
    expect(await noMoveFolders(b)).toEqual([]);
    expect(await moveOf(id)).toMatchObject({ pending: [] });
    expect((await moveOf(id))!.asideOnTarget).toBeFalsy();
  }, 90_000);

  // --- Round 1 of the review of #69 -----------------------------------------

  it("offers no backups of the host it lives on after a going back that was given up before its switch (sec 1)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a, { backups: 1 });
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move.state).toBe("moved");
    // As a going back given up before its switch leaves it: on the target, with who went back.
    const admin = await nodesAdmin();
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { revertedBy: OWNER, givenUpBy: admin } });
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    const made = await backupMadeOn(b, id, "made-here.tar.gz");

    expect(await moves.moveView(id, OWNER)).toBeNull();
    await expect(moves.moveTargetBackups(id, OWNER)).rejects.toMatchObject({ code: "NO_TARGET_BACKUPS" });
    await expect(moves.keepTargetBackups(id, OWNER)).rejects.toMatchObject({ code: "NO_TARGET_BACKUPS" });
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: b.nodeId });
    expect(await exists(path.join(backupsDir(b), made.location))).toBe(true);
  }, 90_000);

  it("lists only the backups made on the target before the server went back (sec 1)", async () => {
    const { b, id, made } = await wentBackWithBackup();
    const later = await backupMadeOn(b, id, "later.tar.gz");
    await BackupModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(later.id) },
      { $set: { createdAt: new Date(Date.now() + 60 * 60_000) } },
    );
    expect((await moves.moveView(id, OWNER))!.targetBackups!.items.map((i) => i.id)).toEqual([made.id]);
  }, 90_000);

  it("moves no backup back to a source its server is not on (sec 1)", async () => {
    const { b, id, made } = await wentBackWithBackup();
    await ServerModel.updateOne({ _id: id }, { $set: { host: b.nodeId } });
    await expect(moves.moveTargetBackups(id, OWNER)).rejects.toMatchObject({ code: "NO_TARGET_BACKUPS" });
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: b.nodeId });
  }, 90_000);

  it("refuses moving the backups back while a backup is restored into the server", async () => {
    const { b, id, made } = await wentBackWithBackup();
    await ServerModel.updateOne({ _id: id }, { $set: { restoringSince: new Date() } });
    await expect(moves.moveTargetBackups(id, OWNER)).rejects.toMatchObject({ statusCode: 409, code: "NO_TARGET_BACKUPS" });
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: b.nodeId });
  }, 90_000);

  it("moves a backup back but keeps its old copy while a restore of it runs, saying so (sec 6)", async () => {
    const { a, b, id, made } = await wentBackWithBackup();
    const { AsyncJobModel } = await import("@/lib/db/models/async-job");
    // Into another server: its own server is not held by it.
    await AsyncJobModel.create({
      type: "backup:restore",
      status: "running",
      progress: 10,
      message: "Copying",
      payload: { backupId: made.id, serverId: new mongoose.Types.ObjectId().toString() },
    });
    const warned: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...said) => void warned.push(said.map(String).join(" ")));
    await moves.moveTargetBackups(id, OWNER);
    const view = await until(async () => {
      const now = await moves.moveView(id, OWNER);
      return now?.targetBackups && !now.targetBackups.moving ? now : null;
    }).finally(() => warn.mockRestore());
    // Said in the log too, as what an interrupted one left.
    expect(warned).toContainEqual(expect.stringMatching(/made-there\.tar\.gz: .*old copy on the target was kept/));
    expect(await moves.activeMoveCount()).toBe(0);
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: a.nodeId });
    expect(await readFile(path.join(backupsDir(a), made.location))).toEqual(made.bytes);
    // The old copy stays where the restore reads it, listed.
    expect(await readFile(path.join(backupsDir(b), made.location))).toEqual(made.bytes);
    expect(view.targetBackups).toMatchObject({ items: [], failed: [{ name: "made-there.tar.gz", error: expect.stringMatching(/restore/) }] });
  }, 90_000);

  it("moves the backups back once when asked twice at once, and keeps none while they move (beh 4, sec 7)", async () => {
    const { a, id, made, others } = await wentBackWithBackup(undefined, ["second.tar.gz"]);
    const [second] = others;
    // The first archive's copy waits on its way to the source.
    let hold: () => void = () => {};
    const held = new Promise<void>((resolve) => (hold = resolve));
    let reached = false;
    onPiece = async (method, index, nodeId) => {
      if (method === "GET" && index === 0 && nodeId === a.nodeId && !reached) {
        reached = true;
        await held;
      }
    };
    try {
      const asked = await Promise.allSettled([moves.moveTargetBackups(id, OWNER), moves.moveTargetBackups(id, OWNER)]);
      expect(asked.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(asked.find((r) => r.status === "rejected")).toMatchObject({ reason: { statusCode: 409, code: "NO_TARGET_BACKUPS" } });
      await until(() => reached);
      // A move of the panel waits for it; so does a self-update, by the same filter (countInFlight).
      expect(await moves.activeMoveCount()).toBe(1);
      await expect(moves.keepTargetBackups(id, OWNER)).rejects.toMatchObject({ code: "NO_TARGET_BACKUPS" });
      await expect(moves.moveTargetBackups(id, OWNER)).rejects.toMatchObject({ code: "NO_TARGET_BACKUPS" });
      expect((await moves.moveView(id, OWNER))!.targetBackups).toMatchObject({ moving: true, canKeep: false });
    } finally {
      onPiece = null;
      hold();
    }
    await until(async () => (await moves.moveView(id, OWNER))?.targetBackups === null);
    for (const backup of [made, second]) {
      expect(await BackupModel.findById(backup.id).lean()).toMatchObject({ host: a.nodeId });
    }
    // Moved once: nothing listed as failed, one entry in the log for both.
    expect((await ServerMoveModel.findOne({ serverId: id }).lean())?.targetBackupsFailed).toBeUndefined();
    expect(await ProjectLogModel.find({ action: "SERVER_MOVE_BACKUPS_BACK" }).lean()).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ count: 2 }) }),
    ]);
    expect(await ProjectLogModel.countDocuments({ action: "SERVER_MOVE_BACKUPS_KEPT" })).toBe(0);
  }, 90_000);

  it("keeps them or moves them back, never both, when asked for both at once (beh 4)", async () => {
    const { a, b, id, made } = await wentBackWithBackup();
    const asked = await Promise.allSettled([moves.moveTargetBackups(id, OWNER), moves.keepTargetBackups(id, OWNER)]);
    expect(asked.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(asked.find((r) => r.status === "rejected")).toMatchObject({ reason: { statusCode: 409, code: "NO_TARGET_BACKUPS" } });
    if (asked[1].status === "fulfilled") {
      // Kept: nothing moves, and moving them back is said no more.
      expect((await ServerMoveModel.findOne({ serverId: id }).lean())?.targetBackupsMoving).toBeUndefined();
      expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: b.nodeId });
      expect(await ProjectLogModel.countDocuments({ action: "SERVER_MOVE_BACKUPS_BACK" })).toBe(0);
    } else {
      await until(async () => (await BackupModel.findById(made.id).lean())?.host === a.nodeId);
      expect((await ServerMoveModel.findOne({ serverId: id }).lean())?.targetBackupsKept).toBeFalsy();
      expect(await ProjectLogModel.countDocuments({ action: "SERVER_MOVE_BACKUPS_KEPT" })).toBe(0);
    }
  }, 90_000);

  it("stops moving the backups back before the next one once they are kept meanwhile (beh 4)", async () => {
    const { a, b, id, made, others } = await wentBackWithBackup(undefined, ["second.tar.gz"]);
    const [second] = others;
    // Both are listed: made on the target while the server was there.
    expect((await moves.moveView(id, OWNER))!.targetBackups!.items).toHaveLength(2);
    let hold: () => void = () => {};
    const held = new Promise<void>((resolve) => (hold = resolve));
    let reached = false;
    onPiece = async (method, index, nodeId) => {
      if (method === "GET" && index === 0 && nodeId === a.nodeId && !reached) {
        reached = true;
        await held;
      }
    };
    try {
      await moves.moveTargetBackups(id, OWNER);
      await until(() => reached);
      // As another panel that took the decision would have written it.
      await ServerMoveModel.updateOne({ serverId: id }, { $set: { targetBackupsKept: true } });
    } finally {
      onPiece = null;
      hold();
    }
    await until(async () => (await BackupModel.findById(made.id).lean())?.host === a.nodeId);
    // Once moving them back has ended: it says so in the log.
    const logged = await until(() => ProjectLogModel.findOne({ action: "SERVER_MOVE_BACKUPS_BACK" }).lean());
    expect(logged.details).toMatchObject({ count: 1 });
    expect((await ServerMoveModel.findOne({ serverId: id }).lean())?.targetBackupsMoving).toBeUndefined();
    expect(await BackupModel.findById(second.id).lean()).toMatchObject({ host: b.nodeId });
    expect(await exists(path.join(backupsDir(b), second.location))).toBe(true);
  }, 90_000);

  it("lists what a panel stopped in the middle of moving a backup back may have left, at its next start (beh 9, sec 7)", async () => {
    const { a, b, id, made } = await wentBackWithBackup();
    const move = (await ServerMoveModel.findOne({ serverId: id }).lean())!;
    const toPath = hosts.recordPath(a.nodeId, `${id}/made-there.tar.gz`);
    // As a panel left it that stopped while it copied the archive.
    await ServerMoveModel.collection.updateOne(
      { _id: move._id },
      {
        $set: {
          targetBackupsMoving: {
            by: "a-panel-gone",
            at: new Date(),
            current: {
              backupId: new mongoose.Types.ObjectId(made.id),
              name: "made-there.tar.gz",
              from: hosts.recordPath(b.nodeId, made.location),
              to: toPath,
            },
          },
        },
      },
    );
    expect((await moves.moveView(id, OWNER))!.targetBackups).toMatchObject({ moving: true });
    await moves.settleMoves();
    const after = (await ServerMoveModel.findById(move._id).lean())!;
    expect(after.targetBackupsMoving).toBeUndefined();
    expect((await moves.moveView(id, OWNER))!.targetBackups).toMatchObject({
      moving: false,
      canMoveBack: true,
      failed: [{ name: "made-there.tar.gz", error: expect.stringContaining(toPath) }],
    });
  }, 90_000);

  it("shows one who may not see the server's backups nothing once only what moving them back said is left (round 2, 1)", async () => {
    const { a, id, made } = await wentBackWithBackup();
    const member = new mongoose.Types.ObjectId().toString();
    await moves.moveTargetBackups(id, OWNER);
    await until(async () => {
      const now = await ServerMoveModel.findOne({ serverId: id }).lean();
      return (await BackupModel.findById(made.id).lean())?.host === a.nodeId && !now?.targetBackupsMoving;
    });
    const move = (await ServerMoveModel.findOne({ serverId: id }).lean())!;
    // As a moving back leaves it whose old copy on the target could not be removed.
    await ServerMoveModel.updateOne(
      { _id: move._id },
      {
        $set: {
          targetBackupsFailed: [
            { backupId: new mongoose.Types.ObjectId(made.id), name: "made-there.tar.gz", error: "Moved back; its old copy on the target could not be removed (x)", left: "x" },
          ],
        },
      },
    );
    expect((await moves.moveView(id, member))!.targetBackups).toBeNull();
    expect((await moves.moveView(id, OWNER))!.targetBackups).toMatchObject({
      count: 0,
      failed: [{ id: made.id, name: "made-there.tar.gz" }],
    });
    // Its going back confirmed since: the move is shown only to who is told of them.
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { state: "confirmed" } });
    expect(await moves.moveView(id, OWNER)).not.toBeNull();
    expect(await moves.moveView(id, member)).toBeNull();
  }, 90_000);

  it("writes an entry in the activity log when the list of what moving back left is dismissed (#140)", async () => {
    const { a, id, made } = await wentBackWithBackup();
    await moves.moveTargetBackups(id, OWNER);
    await until(async () => {
      const now = await ServerMoveModel.findOne({ serverId: id }).lean();
      return (await BackupModel.findById(made.id).lean())?.host === a.nodeId && !now?.targetBackupsMoving;
    });
    const move = (await ServerMoveModel.findOne({ serverId: id }).lean())!;
    await ServerMoveModel.updateOne(
      { _id: move._id },
      {
        $set: {
          targetBackupsFailed: [
            { backupId: new mongoose.Types.ObjectId(made.id), name: "made-there.tar.gz", error: "Moved back; its old copy on the target could not be removed (x)", left: "x" },
          ],
        },
      },
    );
    expect(await ProjectLogModel.countDocuments({ action: "SERVER_MOVE_BACKUPS_DISMISSED" })).toBe(0);

    await moves.keepTargetBackups(id, OWNER);

    // Nothing was kept (it was moved back), so no "kept"; the dismissal is what is written, with who and what.
    expect(await ProjectLogModel.countDocuments({ action: "SERVER_MOVE_BACKUPS_KEPT" })).toBe(0);
    expect(await ProjectLogModel.find({ action: "SERVER_MOVE_BACKUPS_DISMISSED" }).lean()).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ moveId: String(move._id), count: 1 }) }),
    ]);
  }, 90_000);

  /** As a panel leaves it that stopped while it copied the archive, settled since: listed as not moved back. */
  async function cutOffAndSettled(a: Running, b: Running, id: string, made: { id: string; location: string }) {
    const move = (await ServerMoveModel.findOne({ serverId: id }).lean())!;
    const toPath = hosts.recordPath(a.nodeId, `${id}/made-there.tar.gz`);
    await ServerMoveModel.collection.updateOne(
      { _id: move._id },
      {
        $set: {
          targetBackupsMoving: {
            by: "a-panel-gone",
            at: new Date(),
            current: {
              backupId: new mongoose.Types.ObjectId(made.id),
              name: "made-there.tar.gz",
              from: hosts.recordPath(b.nodeId, made.location),
              to: toPath,
            },
          },
        },
      },
    );
    await moves.settleMoves();
    expect((await moves.moveView(id, OWNER))!.targetBackups!.failed).toEqual([
      expect.objectContaining({ error: expect.stringMatching(/^Not moved back/) }),
    ]);
    return toPath;
  }

  it("says no more that a backup was not moved back once a new try moved it, only where the cut-off try left a copy (round 2, 2)", async () => {
    const { a, b, id, made } = await wentBackWithBackup();
    const toPath = await cutOffAndSettled(a, b, id, made);
    // The cut-off try's copy without a record, on the source.
    const stray = Buffer.from("half a copy");
    await mkdir(path.join(backupsDir(a), id), { recursive: true });
    await writeFile(path.join(backupsDir(a), id, "made-there.tar.gz"), stray);
    await moves.moveTargetBackups(id, OWNER);
    const view = await until(async () => {
      const now = await moves.moveView(id, OWNER);
      return now?.targetBackups && !now.targetBackups.moving ? now : null;
    });
    const record = (await BackupModel.findById(made.id).lean())!;
    expect(record).toMatchObject({ host: a.nodeId });
    expect(record.path).not.toBe(toPath);
    expect(view.targetBackups).toMatchObject({ items: [], count: 0 });
    expect(view.targetBackups!.failed).toHaveLength(1);
    expect(view.targetBackups!.failed[0].error).not.toMatch(/Not moved back/);
    expect(view.targetBackups!.failed).toEqual([
      { id: made.id, name: "made-there.tar.gz", error: expect.stringContaining(toPath) },
    ]);
    // Listed, never removed.
    expect(await readFile(path.join(backupsDir(a), id, "made-there.tar.gz"))).toEqual(stray);
  }, 90_000);

  it("says nothing more of a cut-off try once a new try put the backup where it said a copy may be (round 2, 2)", async () => {
    const { a, b, id, made } = await wentBackWithBackup();
    const toPath = await cutOffAndSettled(a, b, id, made);
    // It left nothing there: the new try's copy takes that place.
    await moves.moveTargetBackups(id, OWNER);
    await until(async () => {
      const now = await ServerMoveModel.findOne({ serverId: id }).lean();
      return (await BackupModel.findById(made.id).lean())?.host === a.nodeId && !now?.targetBackupsMoving;
    });
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ path: toPath });
    expect((await ServerMoveModel.findOne({ serverId: id }).lean())?.targetBackupsFailed).toBeUndefined();
    expect((await moves.moveView(id, OWNER))!.targetBackups).toBeNull();
  }, 90_000);

  it("gives back at the next settling a claim on moving the backups back that it could not give back at its end (round 2, 3)", async () => {
    const { a, id, made } = await wentBackWithBackup();
    const real = ServerMoveModel.updateOne.bind(ServerMoveModel) as (...args: unknown[]) => unknown;
    let cut = false;
    const failing = vi.spyOn(ServerMoveModel, "updateOne").mockImplementation(((...args: unknown[]) => {
      const unset = (args[1] as { $unset?: Record<string, unknown> } | undefined)?.$unset;
      if (!cut && unset && "targetBackupsMoving" in unset) {
        cut = true;
        return Promise.reject(new Error("connection reset by the database"));
      }
      return real(...args);
    }) as never);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await moves.moveTargetBackups(id, OWNER);
      await until(() => said.mock.calls.some((call) => /claim on moving the backups back stayed/.test(String(call[0]))));
    } finally {
      failing.mockRestore();
      said.mockRestore();
    }
    expect(await BackupModel.findById(made.id).lean()).toMatchObject({ host: a.nodeId });
    await moves.settleMoves();
    const after = (await ServerMoveModel.findOne({ serverId: id }).lean())!;
    expect(after.targetBackupsMoving).toBeUndefined();
    // It had ended: nothing it was at is listed.
    expect(after.targetBackupsFailed).toBeUndefined();
    expect((await moves.moveView(id, OWNER))!.targetBackups).toBeNull();
  }, 90_000);

  it("shows the backups made on the target, and what a given-up wait left, only to who may see the server's backups (sec 5)", async () => {
    const { id } = await wentBackWithBackup();
    const member = new mongoose.Types.ObjectId().toString();
    expect((await moves.moveView(id, member))!.targetBackups).toMatchObject({ items: [], count: 1, failed: [], canKeep: false });
    expect((await moves.moveView(id, OWNER))!.targetBackups).toMatchObject({ count: 1, items: [{ name: "made-there.tar.gz" }] });
    const move = (await ServerMoveModel.findOne({ serverId: id }).lean())!;
    await ServerMoveModel.updateOne(
      { _id: move._id },
      {
        $set: {
          waitGivenUp: [
            { cleanup: "removeCopies", host: move.to, folder: null, archives: ["x/a.tar.gz", "x/b.tar.gz"], at: new Date(), by: OWNER },
          ],
        },
      },
    );
    expect((await moves.moveView(id, member))!.waitGivenUp).toEqual([
      expect.objectContaining({ cleanup: "removeCopies", archives: [], archiveCount: 2 }),
    ]);
    expect((await moves.moveView(id, OWNER))!.waitGivenUp).toEqual([
      expect.objectContaining({ archives: ["x/a.tar.gz", "x/b.tar.gz"], archiveCount: 2 }),
    ]);
  }, 90_000);

  it("keeps a failed move whose wait was given up shown from the give-up, and says what stayed when a moved one is confirmed (sec 4, beh 7)", async () => {
    const setAside = flaky("setAside");
    const a = await nodeRunning("node-a", setAside.tamper);
    const b = await nodeRunning("node-b");
    const { id, server, dir } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    expect(move).toMatchObject({ state: "moved", pending: ["setAside"] });
    await away(a);
    const admin = await nodesAdmin();
    // Long ago, as a host that stayed away for days.
    const long = new Date(Date.now() - 10 * 24 * 60 * 60_000);
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { finishedAt: long } });
    await moves.giveUpWait(id, admin);
    setAside.state.failing = false;
    await back(a);
    await moves.confirmMove(id, OWNER);
    expect((await finished(id)).state).toBe("confirmed");
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { finishedAt: long, confirmedAt: long } });
    // Shown from the give-up on, with what it left.
    expect((await moves.moveView(id, OWNER))?.waitGivenUp).toEqual([
      expect.objectContaining({ cleanup: "setAside", folder: `proj-${server.identifier}` }),
    ]);
    // The confirmation says the folder stayed, not that the copy was deleted with its size.
    const logged = (await ProjectLogModel.findOne({ action: "SERVER_MOVE_SOURCE_DELETED" }).lean())!;
    expect(logged.details).toMatchObject({ bytes: null, stayed: [`proj-${server.identifier}`] });
    // And it did stay.
    expect(await exists(dir)).toBe(true);

    // A failed one: shown from its give-up too, though it ended long before.
    await ServerMoveModel.updateOne(
      { _id: move._id },
      { $set: { state: "failed", asideOnTarget: false, pending: [], finishedAt: long } },
    );
    expect(await moves.moveView(id, OWNER)).not.toBeNull();
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { "waitGivenUp.0.at": long } });
    expect(await moves.moveView(id, OWNER)).toBeNull();
  }, 90_000);

  it("names in its offer only the hosts whose cleanups it stops waiting for (beh 8)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id } = await serverOn(a);
    await moves.requestMove(id, b.nodeId, OWNER);
    const move = await finished(id);
    // A cleanup that holds the server's mark is never given up, nor its host named.
    await ServerMoveModel.updateOne(
      { _id: move._id },
      { $set: { pending: ["setAside", "removeTargetContainer"], asideOnSource: false } },
    );
    await away(a);
    const admin = await nodesAdmin();
    expect(await moves.moveView(id, admin)).toMatchObject({
      canGiveUpWait: true,
      giveUpWaitHosts: [expect.objectContaining({ id: a.nodeId })],
    });
    const view = await moves.giveUpWait(id, admin);
    expect(view.pending).toEqual(["removeTargetContainer"]);
    expect(view.waitGivenUp.map((w) => w.cleanup)).toEqual(["setAside"]);
    // Not settled with its host back: the stand-in's container on the target is the server's.
    await ServerMoveModel.updateOne({ _id: move._id }, { $set: { pending: [] } });
  }, 90_000);

  it("re-checks a port pick as the run checks its servers: still on the host, a target open to it, a port of its own (sec 2, beh 3)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const blocked = await serverOn(a);
    b.fake.listen(blocked.server.port);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done", 30_000);
    const free = blocked.server.port + 1;
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ canPickPort: true });

    // Its target closed to its project since.
    const open = (await NodeModel.findById(b.nodeId).lean())!.allowedProjects;
    await NodeModel.updateOne({ _id: b.nodeId }, { $set: { allowedProjects: ["other"] } });
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ canPickPort: false });
    await expect(empty.moveSkippedWithPort(a.nodeId, blocked.id, free, OWNER)).rejects.toMatchObject({
      statusCode: 403,
      code: "NODE_NOT_OPEN",
    });
    await NodeModel.updateOne({ _id: b.nodeId }, open == null ? { $unset: { allowedProjects: 1 } } : { $set: { allowedProjects: open } });

    // Reached by name since: a port is not what it needs.
    await ServerModel.updateOne({ _id: blocked.id }, { $set: { route: { name: "lobby" } } });
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ canPickPort: false });
    await expect(empty.moveSkippedWithPort(a.nodeId, blocked.id, free, OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: "NO_PORT_NEEDED",
    });
    await ServerModel.updateOne({ _id: blocked.id }, { $unset: { route: 1 } });

    // Moved off the host by hand since.
    await ServerModel.updateOne({ _id: blocked.id }, { $set: { host: "local" } });
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ canPickPort: false });
    await expect(empty.moveSkippedWithPort(a.nodeId, blocked.id, free, OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: "NOT_ON_HOST",
    });
    expect(await moveOf(blocked.id)).toBeNull();
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({ state: "skipped", reasonCode: "PORT_IN_USE" });

    // Deleted since (round 2, 4).
    await ServerModel.deleteOne({ _id: blocked.id });
    await expect(empty.moveSkippedWithPort(a.nodeId, blocked.id, free, OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: "SERVER_DELETED",
    });
  }, 60_000);

  it("leaves a server skipped, not failed, when its RCON port cannot be asked about on the target (beh 6)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      ports: {
        ...host.ports,
        check: async (port, options) => {
          if (port === 29575) throw new Error("connection reset");
          return host.ports.check(port, options);
        },
      },
    }));
    const blocked = await serverOn(a);
    await ServerModel.updateOne({ _id: blocked.id }, { $set: { rconPort: 29575 } });
    b.fake.listen(blocked.server.port);
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done", 30_000);
    expect((await empty.emptyRunView(a.nodeId))!.items[0]).toMatchObject({
      state: "skipped",
      reasonCode: "PORT_IN_USE",
      reasonParams: { port: blocked.server.port, kind: "game" },
    });
  }, 60_000);

  it("looks for a free port for a skipped server for a short while only (beh 6)", async () => {
    const a = await nodeRunning("node-a");
    let slow = 0;
    const b = await nodeRunning("node-b", (host) => ({
      ...host,
      ports: {
        ...host.ports,
        check: async (port, options) => {
          if (slow && port > slow) {
            await new Promise((resolve) => setTimeout(resolve, 400));
            return { status: "taken", by: "listener" };
          }
          return host.ports.check(port, options);
        },
      },
    }));
    const blocked = await serverOn(a);
    await ServerModel.updateOne({ _id: blocked.id }, { $set: { rconPort: blocked.server.port - 1000 } });
    slow = blocked.server.port;
    b.fake.listen(blocked.server.port);
    const began = Date.now();
    await empty.startHostEmptying(a.nodeId, b.nodeId, OWNER);
    await until(async () => (await HostEmptyRunModel.findOne({ from: a.nodeId }).lean())?.state === "done", 30_000);
    // 40 ports of 0.4 s each would be 16 s.
    expect(Date.now() - began).toBeLessThan(8_000);
    const item = (await empty.emptyRunView(a.nodeId))!.items[0];
    expect(item).toMatchObject({ state: "skipped", reasonParams: { kind: "game" }, canPickPort: true });
    expect(item.reasonParams).not.toHaveProperty("free");
  }, 60_000);

  it("says no total while a backup's size is not known yet, and never counts back (beh 5)", async () => {
    const a = await nodeRunning("node-a");
    const b = await nodeRunning("node-b");
    const { id, archives } = await serverOn(a, { backups: 2 });
    await BackupModel.updateMany({ serverId: id }, { $unset: { size: 1 } });
    // Held at the second backup's copy to the target: the third transfer b reads.
    let gets = 0;
    let hold: () => void = () => {};
    const held = new Promise<void>((resolve) => (hold = resolve));
    let reached = false;
    let atFolder: unknown;
    onPiece = async (method, index, nodeId) => {
      if (method !== "GET" || index !== 0 || nodeId !== b.nodeId) return;
      gets++;
      if (gets === 1) atFolder = (await moves.moveView(id, OWNER))?.copy;
      if (gets === 3) {
        reached = true;
        await held;
      }
    };
    try {
      await moves.requestMove(id, b.nodeId, OWNER);
      await until(() => reached);
      const move = (await moveOf(id))!;
      // While the folder was copied, the backups' sizes were not known: no total.
      expect(atFolder).toMatchObject({ total: null });
      const view = (await moves.moveView(id, OWNER))!;
      expect(view.copy!.bytes).toBeGreaterThanOrEqual(move.listing!.bytes + archives[0].bytes.length);
      expect(view.copy!.total).toBe(move.listing!.bytes + archives[0].bytes.length + archives[1].bytes.length);
    } finally {
      onPiece = null;
      hold();
    }
    expect((await finished(id)).state).toBe("moved");
  }, 60_000);
});
