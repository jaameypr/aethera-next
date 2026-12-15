import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import type { Host, ServerRef } from "@/host/types";
import { b64url } from "@/host/protocol/codec";
import { TOTAL_HASH_HEADER } from "@/host/protocol/messages";
import { nodeMaker } from "./maker";

// A server's files on a node, with the runner program, the panel's real
// routes (bulk pieces included) and a real folder on the runner's side, in
// one process: the file manager, add-ons and the server's folder through the
// remote host; large files both ways through connections that break; what
// the runner refuses; a node that goes away or is revoked mid-way.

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
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let servers: typeof import("@/lib/services/server.service");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();
const bulkRoutes = {} as Record<"PUT" | "GET", Handler>;
const PANEL = "https://panel.test";
const OWNER = new mongoose.Types.ObjectId().toString();

/**
 * A connection that breaks once, before the request reaches the panel or
 * after, its answer lost. Or a piece that comes with totals that are not
 * the whole's ("lie"), or after which the panel ends the transfer ("end").
 */
interface Cut {
  method: "GET" | "PUT";
  index: number;
  when: "before" | "after" | "lie" | "end";
}
let cuts: Cut[] = [];
/** Every piece request, as "METHOD index". */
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
    const cut = at >= 0 ? cuts.splice(at, 1)[0] : null;
    if (cut?.when === "before") throw new TypeError("fetch failed: other side closed");
    const res = await bulkRoutes[method](new NextRequest(url, init as never), {
      params: Promise.resolve({ transfer: id, index }),
    });
    if (cut?.when === "after") {
      await res.arrayBuffer();
      throw new TypeError("fetch failed: the answer was lost");
    }
    if (cut?.when === "end") bulk.closeTransfer(id);
    if (cut?.when === "lie" && res.headers.get(TOTAL_HASH_HEADER)) {
      const headers = new Headers(res.headers);
      headers.set(TOTAL_HASH_HEADER, b64url(createHash("sha256").update("something else").digest()));
      return new Response(await res.arrayBuffer(), { status: res.status, headers });
    }
    return res;
  }
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

let root: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-files-on-node-"));
  // The panel's own folder: where an uploaded modpack file waits.
  process.env.AETHERA_DATA_DIR = path.join(root, "panel");
  await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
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
  servers = await import("@/lib/services/server.service");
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
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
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
  /** The node's data folder: its servers' folders are in it. */
  data: string;
  stop: AbortController;
  logs: string[];
  /** Resolves once the runner stopped and nothing of it writes to its state folder. */
  done?: Promise<unknown>;
}

const running: Running[] = [];
let counter = 0;

/** The local host a runner uses, on a folder of the test's; its ports are all free. */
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

async function nodeRunning(name = "node-a"): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker());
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

async function until<T>(check: () => Promise<T | undefined | false | null> | T | undefined | false | null, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out. Runners said:\n${running.flatMap((r) => r.logs).join("\n")}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A server on the node, with these files in its folder. */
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
    // Once it returned, nothing of it writes there any more.
    await r.done?.catch(() => {});
    await rm(r.stateDir, { recursive: true, force: true });
  }
  presence.forgetAll();
  outbox.dropAll();
});

describe("the file manager of a server on a node", () => {
  it("lists, reads, writes, moves and removes in the server's folder on the node", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r, { "config/a.toml": "a = 1", "server.properties": "motd=hi" });

    const tree = await host.files.tree(ref);
    expect(tree.map((n) => n.path)).toEqual(["config", "server.properties"]);
    expect(tree[0].children?.map((n) => n.path)).toEqual(["config/a.toml"]);
    expect(await host.files.read(ref, "config/a.toml")).toEqual({ content: "a = 1", size: 5 });

    await host.files.write(ref, "config/b.toml", "b = 2");
    expect(await readFile(path.join(dir, "config", "b.toml"), "utf-8")).toBe("b = 2");
    await host.files.move(ref, "config/b.toml", "b.toml");
    await host.files.remove(ref, "b.toml");
    await expect(stat(path.join(dir, "b.toml"))).rejects.toThrow();
  });

  it("marks a folder not all of whose entries are listed, through the panel's service", async () => {
    const r = await nodeRunning();
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) files[`logs/l${i}.log`] = "x";
    const { ref } = await serverOn(r, { ...files, "a.txt": "a" });
    const server = await ServerModel.create({
      _id: ref.id,
      name: "Tree",
      projectKey: ref.projectKey,
      identifier: ref.identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 28500 + counter,
      memory: 1024,
      status: "stopped",
      host: r.nodeId,
    });
    const { fileTreeBudget } = await import("@/host/local/files");
    const before = { ...fileTreeBudget };
    fileTreeBudget.entries = 10;
    try {
      const { getFileTree } = await import("@/lib/services/file.service");
      const tree = await getFileTree(server._id.toString());
      const logs = tree.find((n) => n.name === "logs")!;
      expect(logs.truncated).toBe(true);
      expect(logs.children!.length).toBe(8);
      expect(tree.find((n) => n.name === "a.txt")!.truncated).toBeUndefined();
    } finally {
      Object.assign(fileTreeBudget, before);
    }
  });

  it("writes a text too long for an order as a transfer", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r);
    // Every character escaped in JSON: far more than an order holds inline.
    const text = "\u0001".repeat(1024 * 1024);
    await host.files.write(ref, "big.txt", text);
    expect(await readFile(path.join(dir, "big.txt"), "utf-8")).toBe(text);
    expect(pieces).toContain("GET 0");
  });

  it("tells a message the node's host wrote as it would locally, with the node's name in front", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "config/a.toml": "a" });
    const err = await host.files.read(ref, "config").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("Error");
    expect((err as Error).message).toBe("Node node-a: Cannot read a directory");
    // Shown to the user as it is.
    const { publicErrorMessage } = await import("@/lib/api/errors");
    expect(publicErrorMessage(err)).toBe("Node node-a: Cannot read a directory");
    // The name it has now.
    await NodeModel.updateOne({ _id: r.nodeId }, { name: "berlin" });
    await expect(host.files.read(ref, "config")).rejects.toThrow("Node berlin: Cannot read a directory");
  });

  it("is refused by the runner for a path out of the server's folder, and nothing outside is touched", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r, { "a.txt": "a" });
    const outside = path.join(r.data, "secret.txt");
    await writeFile(outside, "secret");
    await symlink(outside, path.join(dir, "link.txt"), "file");

    for (const bad of ["../../secret.txt", outside, "/etc/passwd"]) {
      await expect(host.files.read(ref, bad)).rejects.toMatchObject({ code: "OUTSIDE_SERVER_DIR" });
      await expect(host.files.write(ref, bad, "mine")).rejects.toMatchObject({ code: "OUTSIDE_SERVER_DIR" });
      await expect(host.files.upload(ref, bad, new Uint8Array([1]))).rejects.toMatchObject({
        code: "OUTSIDE_SERVER_DIR",
      });
      await expect(host.files.remove(ref, bad)).rejects.toMatchObject({ code: "OUTSIDE_SERVER_DIR" });
    }
    await expect(host.files.read(ref, "link.txt")).rejects.toThrow(/Not a plain file/);
    await expect(host.files.download(ref, "link.txt")).rejects.toThrow(/Not a plain file/);
    expect(await readFile(outside, "utf-8")).toBe("secret");
  });

  it("uploads and downloads a large file whole through connections that break once", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r);
    const data = randomBytes(30 * MiB + 17);

    cuts = [
      { method: "GET", index: 1, when: "after" },
      { method: "GET", index: 2, when: "before" },
    ];
    await host.files.uploadStream(ref, "world/region.mca", streamOf(data));
    expect(sha(await readFile(path.join(dir, "world", "region.mca")))).toBe(sha(data));
    expect(pieces.filter((p) => p === "GET 1")).toHaveLength(2);

    pieces = [];
    cuts = [
      { method: "PUT", index: 0, when: "after" },
      { method: "PUT", index: 3, when: "before" },
    ];
    const down = await host.files.download(ref, "world/region.mca");
    expect(down).toMatchObject({ filename: "region.mca", size: data.byteLength });
    expect(sha(await bytesOf(down.stream))).toBe(sha(data));
    expect(pieces.filter((p) => p === "PUT 0")).toHaveLength(2);
    await until(() => bulk.transferCount(r.nodeId) === 0);
  });

  it.each([
    ["the whole is not what its last piece says", { method: "GET", index: 2, when: "lie" }, 1],
    ["a piece cannot be had however often it is asked for", { method: "GET", index: 1, when: "before" }, 10],
    ["the panel ends it", { method: "GET", index: 1, when: "end" }, 1],
  ] as const)(
    "leaves the file on the node as it was when an upload fails after some pieces arrived: %s",
    async (_what, cut, times) => {
      const r = await nodeRunning();
      const old = randomBytes(MiB);
      const { ref, dir, host } = await serverOn(r, { "world/level.dat": old });
      cuts = Array.from({ length: times }, () => ({ ...cut }));
      await expect(host.files.uploadStream(ref, "world/level.dat", streamOf(randomBytes(20 * MiB)))).rejects.toThrow();
      expect(pieces).toContain("GET 1");
      expect(sha(await readFile(path.join(dir, "world", "level.dat")))).toBe(sha(old));
      const left = (await readdir(dir, { recursive: true })).filter((name) => /\.aethera-[^/\\]*\.tmp$/.test(path.basename(name)));
      expect(left).toEqual([]);
      expect(bulk.transferCount(r.nodeId)).toBe(0);
    },
  );

  it("uploads bytes it holds with their size, and an empty file", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r);
    await host.files.upload(ref, "a.bin", new Uint8Array([1, 2, 3]));
    await host.files.upload(ref, "empty.bin", new Uint8Array(0));
    expect([...(await readFile(path.join(dir, "a.bin")))]).toEqual([1, 2, 3]);
    expect((await readFile(path.join(dir, "empty.bin"))).byteLength).toBe(0);
    const empty = await host.files.download(ref, "empty.bin");
    expect(empty.size).toBe(0);
    expect((await bytesOf(empty.stream)).byteLength).toBe(0);
  });

  it("downloads a folder as a zip, named after it", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "config/a.toml": "a = 1", "config/b.toml": "b = 2" });
    const zip = await host.files.downloadZip(ref, "config");
    expect(zip.filename).toBe("config.zip");
    const bytes = await bytesOf(zip.stream);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(bytes.includes(Buffer.from("b.toml"))).toBe(true);
    // The whole folder is named as on this machine: after the server's folder.
    const all = await host.files.downloadZip(ref, ".");
    expect(all.filename).toBe(`${ref.projectKey}-${ref.identifier}.zip`);
    await bytesOf(all.stream);
  });

  it("fails a download of a folder before anything is sent, so the caller can zip it", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "config/a.toml": "a" });
    await expect(host.files.download(ref, "config")).rejects.toThrow(/directory/);
    await expect(host.files.download(ref, "missing.txt")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(bulk.transferCount(r.nodeId)).toBe(0);
  });

  it("stops sending a download its reader gave up on", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "big.bin": randomBytes(40 * MiB) });
    const down = await host.files.download(ref, "big.bin");
    const reader = down.stream.getReader();
    await reader.read();
    await reader.cancel();
    await until(() => bulk.transferCount(r.nodeId) === 0);
    // The runner stops at the next piece it cannot hand over, and answers the order.
    await until(() => outbox.pendingCount(r.nodeId) === 0);
    expect(pieces.length).toBeLessThan(5);
  });
});

describe("add-ons of a server on a node", () => {
  it("are listed, uploaded, disabled and removed on the node", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r, { "mods/a.jar": "a" });
    const added = await host.addons.upload(ref, "mods", "b.jar", new Uint8Array([1, 2]));
    expect(added).toMatchObject({ filename: "b.jar", size: 2, enabled: true });
    await host.addons.setEnabled(ref, "mods", "b.jar", false);
    const listed = await host.addons.list(ref, "mods");
    expect(listed.map((a) => [a.filename, a.enabled]).sort()).toEqual([
      ["a.jar", true],
      ["b.jar", false],
    ]);
    await host.addons.remove(ref, "mods", "a.jar");
    expect((await readdir(path.join(dir, "mods"))).filter((n) => n !== ".disabled")).toEqual([]);
    // The runner's guard refuses a name that is not a plain one.
    await expect(host.addons.upload(ref, "mods", "../x.jar", new Uint8Array([1]))).rejects.toMatchObject({
      code: "REFUSED",
    });
  });
});

describe("the file manager and add-ons of a server on a node, through the panel's services", () => {
  async function stored(r: Running, ref: ServerRef, status: "running" | "stopped") {
    return ServerModel.create({
      _id: ref.id,
      name: "Files",
      projectKey: ref.projectKey,
      identifier: ref.identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 27000 + counter,
      memory: 1024,
      status,
      host: r.nodeId,
    });
  }

  it("works on a running server as on this machine: files read and written, add-ons listed, add-on changes wait for a stop", async () => {
    const r = await nodeRunning();
    const { ref, dir } = await serverOn(r, { "server.properties": "motd=hi", "mods/a.jar": "a", "plugins/p.jar": "p" });
    const id = (await stored(r, ref, "running"))._id.toString();
    const files = await import("@/lib/services/file.service");
    const addons = await import("@/lib/services/addon.service");

    expect((await files.getFileTree(id)).map((n) => n.name).sort()).toEqual(["mods", "plugins", "server.properties"]);
    expect((await files.readFile(id, "server.properties")).content).toBe("motd=hi");
    await files.writeFile(id, "server.properties", "motd=new");
    expect(await readFile(path.join(dir, "server.properties"), "utf-8")).toBe("motd=new");
    expect((await addons.listMods(id)).map((m) => m.filename)).toEqual(["a.jar"]);
    expect((await addons.listPlugins(id)).map((m) => m.filename)).toEqual(["p.jar"]);
    await expect(addons.uploadMod(id, new File(["b"], "b.jar"))).rejects.toThrow("Server must be stopped");
    await expect(addons.deletePlugin(id, "p.jar")).rejects.toThrow("Server must be stopped");
    expect(await readdir(path.join(dir, "mods"))).toEqual(["a.jar"]);
  });

  it("lets a user have two downloads open, and a server two; a third waits until one has finished", async () => {
    const r = await nodeRunning();
    const one = await serverOn(r, { "a.bin": randomBytes(20 * MiB), "b.bin": randomBytes(20 * MiB) });
    const two = await serverOn(r, { "c.bin": randomBytes(20 * MiB) });
    const s1 = (await stored(r, one.ref, "stopped"))._id.toString();
    const s2 = (await stored(r, two.ref, "stopped"))._id.toString();
    const files = await import("@/lib/services/file.service");
    const alice = new mongoose.Types.ObjectId().toString();
    const bob = new mongoose.Types.ObjectId().toString();

    const first = await files.downloadFile(s1, "a.bin", alice);
    const second = await files.downloadFile(s1, "b.bin", alice);
    // Alice has two open: not a third, of any server.
    await expect(files.downloadFile(s2, "c.bin", alice)).rejects.toThrow(/You have 2 downloads open already/);
    await expect(files.downloadFolderAsZip(s2, ".", alice)).rejects.toThrow(/You have 2 downloads open already/);
    // The first server has two open: not a third, by anyone.
    await expect(files.downloadFile(s1, "a.bin", bob)).rejects.toThrow(/This server has 2 downloads open already/);
    const bobs = await files.downloadFile(s2, "c.bin", bob);

    await first.stream.cancel();
    await until(() => bulk.transferCount(r.nodeId) === 2);
    const third = await files.downloadFile(s2, "c.bin", alice);
    for (const open of [second, bobs, third]) await open.stream.cancel();
    await until(() => outbox.pendingCount(r.nodeId) === 0);
  });

  it("works on a stopped server as on this machine: mods, plugins and datapacks changed on the node", async () => {
    const r = await nodeRunning();
    const { ref, dir } = await serverOn(r, { "mods/a.jar": "a", "plugins/p.jar": "p", "world/datapacks/d.zip": "d" });
    const id = (await stored(r, ref, "stopped"))._id.toString();
    const addons = await import("@/lib/services/addon.service");

    await addons.uploadMod(id, new File(["b"], "b.jar"));
    await addons.excludeMod(id, "a.jar");
    expect((await addons.listMods(id)).map((m) => [m.filename, m.enabled]).sort()).toEqual([
      ["a.jar", false],
      ["b.jar", true],
    ]);
    await addons.deletePlugin(id, "p.jar");
    expect(await addons.listPlugins(id)).toEqual([]);
    await addons.uploadDatapack(id, new File(["e"], "e.zip"));
    await addons.deactivateDatapack(id, "d.zip");
    expect((await addons.listDatapacks(id)).map((m) => [m.filename, m.enabled]).sort()).toEqual([
      ["d.zip", false],
      ["e.zip", true],
    ]);
    expect(await readFile(path.join(dir, "world", "datapacks", "e.zip"), "utf-8")).toBe("e");
  });
});

describe("the players of a stopped server on a node", () => {
  it("are read from its files on the node, and changed there", async () => {
    const r = await nodeRunning();
    const { ref, dir } = await serverOn(r, {
      "whitelist.json": JSON.stringify([
        { uuid: "u-alice", name: "Alice" },
        { uuid: "u-bob", name: "Bob" },
      ]),
      "ops.json": JSON.stringify([{ uuid: "u-alice", name: "Alice", level: 4 }]),
      "server.properties": "motd=hi\nwhite-list=false\n",
    });
    const server = await ServerModel.create({
      _id: ref.id,
      name: "Players",
      projectKey: ref.projectKey,
      identifier: ref.identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 26900 + counter,
      memory: 1024,
      status: "stopped",
      host: r.nodeId,
    });
    const id = server._id.toString();
    const players = await import("@/lib/services/minecraft-players.service");

    expect(await players.listPlayers(id)).toEqual({
      running: false,
      whitelist: [
        { uuid: "u-alice", name: "Alice" },
        { uuid: "u-bob", name: "Bob" },
      ],
      ops: [{ uuid: "u-alice", name: "Alice", level: 4 }],
    });
    await players.removeWhitelist(id, "Bob");
    expect(JSON.parse(await readFile(path.join(dir, "whitelist.json"), "utf-8"))).toEqual([{ uuid: "u-alice", name: "Alice" }]);
    await players.setWhitelistEnabled(id, true);
    expect(await readFile(path.join(dir, "server.properties"), "utf-8")).toContain("white-list=true");
    expect(await players.isWhitelistEnabled(id)).toBe(true);
  });
});

describe("a player list that cannot be read", () => {
  /** A stopped server with these files: on this machine, or on a node. */
  async function stoppedWith(where: "here" | "node", files: Record<string, string>) {
    const ref: ServerRef = { id: new mongoose.Types.ObjectId().toString(), projectKey: "proj", identifier: `pl${++counter}` };
    let dir: string;
    let host: string | undefined;
    if (where === "node") {
      const r = await nodeRunning();
      ({ dir } = await serverOn(r, {}));
      ref.identifier = path.basename(dir).slice("proj-".length);
      host = r.nodeId;
    } else {
      dir = path.join(process.env.AETHERA_DATA_DIR!, `${ref.projectKey}-${ref.identifier}`);
    }
    await mkdir(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) await writeFile(path.join(dir, file), content);
    const server = await ServerModel.create({
      _id: ref.id,
      name: "Players",
      projectKey: ref.projectKey,
      identifier: ref.identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 28000 + counter,
      memory: 1024,
      status: "stopped",
      ...(host ? { host } : {}),
    });
    return { id: server._id.toString(), dir };
  }

  it.each(["here", "node"] as const)("is not taken for an empty one, nor written over (%s)", async (where) => {
    const players = await import("@/lib/services/minecraft-players.service");
    // Too large to be read as text: the read fails, it is not "no file".
    const big = JSON.stringify([{ uuid: "u-alice", name: "Alice", pad: "x".repeat(6 * MiB) }]);
    const { id, dir } = await stoppedWith(where, { "whitelist.json": big, "ops.json": "{ not json" });

    await expect(players.listPlayers(id)).rejects.toMatchObject({ code: "TOO_LARGE" });
    await expect(players.removeWhitelist(id, "Alice")).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(await readFile(path.join(dir, "whitelist.json"), "utf-8")).toBe(big);

    await expect(players.removeOp(id, "Alice")).rejects.toMatchObject({ statusCode: 409 });
    await expect(players.setOpLevel(id, "Alice", 2)).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(path.join(dir, "ops.json"), "utf-8")).toBe("{ not json");
  });

  it.each(["here", "node"] as const)("is an empty one when its file is not there (%s)", async (where) => {
    const players = await import("@/lib/services/minecraft-players.service");
    const { id, dir } = await stoppedWith(where, {});
    expect(await players.listPlayers(id)).toEqual({ running: false, whitelist: [], ops: [] });
    expect(await players.isWhitelistEnabled(id)).toBe(false);
    await players.removeWhitelist(id, "Alice");
    expect(JSON.parse(await readFile(path.join(dir, "whitelist.json"), "utf-8"))).toEqual([]);
  });
});

describe("the folder of a server on a node", () => {
  it("is created, measured and removed on the node", async () => {
    const r = await nodeRunning();
    const { ref, dir, host } = await serverOn(r, { "a.txt": "abc" });
    await host.serverDir.remove(ref);
    await expect(stat(dir)).rejects.toThrow();
  });

  it("is measured on the node for the backup quota", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "world/region.mca": randomBytes(3 * MiB) });
    expect(await host.serverDir.size(ref)).toBeGreaterThanOrEqual(3 * MiB);
    const { assertBackupQuota } = await import("@/lib/services/backup.service");
    const server = {
      _id: new mongoose.Types.ObjectId(ref.id),
      projectKey: ref.projectKey,
      identifier: ref.identifier,
      host: r.nodeId,
      maxBackupStorageGb: 2 / 1024,
    } as unknown as Parameters<typeof assertBackupQuota>[0];
    // 3 MiB on the node do not fit in 2 MiB; they fit in 4.
    await expect(assertBackupQuota(server)).rejects.toThrow(/Backup quota exceeded/);
    server.maxBackupStorageGb = 4 / 1024;
    await expect(assertBackupQuota(server)).resolves.toBeUndefined();
  });
});

describe("a server created on a node from an uploaded modpack file", () => {
  const UPLOAD_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

  async function waiting(content: Uint8Array | string): Promise<string> {
    const file = path.join(process.env.AETHERA_DATA_DIR!, ".mrpack-uploads", `pack-${OWNER}-${UPLOAD_ID}.mrpack`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
  }

  function create(nodeId: string) {
    const identifier = `pack${++counter}`;
    return servers.createServer(
      "proj",
      {
        name: "Packed",
        identifier,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 26000 + counter,
        memory: 2048,
        version: "1.21.4",
        packSource: "modrinth",
        packReference: { mrpackUploadId: UPLOAD_ID },
        host: nodeId,
      } as Parameters<typeof servers.createServer>[1],
      OWNER,
    );
  }

  const gone = (file: string) =>
    stat(file).then(
      () => false,
      () => true,
    );

  it("has the pack in its folder on the node, and the panel's copy is gone", async () => {
    const r = await nodeRunning();
    const pack = randomBytes(9 * MiB + 3);
    const file = await waiting(pack);
    const server = await create(r.nodeId);
    expect(server.host).toBe(r.nodeId);
    const onNode = path.join(r.data, "servers", `proj-${server.identifier}`, "pack.mrpack");
    expect(sha(await readFile(onNode))).toBe(sha(pack));
    await until(() => gone(file));
  });

  it("is not created when the pack cannot be passed on: the record and its folder on the node go again, and the pack is kept to try again", async () => {
    const r = await nodeRunning();
    const pack = randomBytes(MiB + 5);
    const file = await waiting(pack);
    // Every try of the pack's piece breaks: the runner gives up on it.
    cuts = Array.from({ length: 10 }, () => ({ method: "GET" as const, index: 0, when: "before" as const }));
    const identifier = `pack${counter + 1}`;
    await expect(create(r.nodeId)).rejects.toThrow(/could not be passed to the server's node[\s\S]*try again/i);
    expect(await ServerModel.countDocuments({ projectKey: "proj", identifier })).toBe(0);
    await expect(stat(path.join(r.data, "servers", `proj-${identifier}`))).rejects.toThrow();
    expect(sha(await readFile(file))).toBe(sha(pack));
    expect(bulk.transferCount(r.nodeId)).toBe(0);
    // The pack is given back: no server is being made with it, and the user may discard it.
    const packs = await import("@/lib/services/pack-uploads.service");
    expect(packs.takenPacks()).toBe(0);
    await packs.discardKeptPack(OWNER, UPLOAD_ID);
    expect(await gone(file)).toBe(true);
    await waiting(pack);

    // Tried again, with the same file.
    cuts = [];
    const server = await create(r.nodeId);
    const onNode = path.join(r.data, "servers", `proj-${server.identifier}`, "pack.mrpack");
    expect(sha(await readFile(onNode))).toBe(sha(pack));
    await until(() => gone(file));
  });

  it("is not created when there is no uploaded file of that id any more, and says to upload it again", async () => {
    const r = await nodeRunning();
    const identifier = `pack${counter + 1}`;
    await expect(create(r.nodeId)).rejects.toThrow(/uploaded modpack file is gone; upload it again/i);
    await expect(create(r.nodeId)).rejects.not.toThrow(/kept/);
    expect(await ServerModel.countDocuments({ projectKey: "proj", identifier })).toBe(0);
    await expect(stat(path.join(r.data, "servers", `proj-${identifier}`))).rejects.toThrow();
  });

  it("takes a slot kept for the panel's own work while users hold all they may", async () => {
    const r = await nodeRunning();
    const pack = randomBytes(MiB);
    await waiting(pack);
    // Users take every slot they can get.
    const held: { close(): void }[] = [];
    for (;;) {
      try {
        held.push(transfer.sendToNode(r.nodeId, new Uint8Array([1]), { kind: "user-upload" }));
      } catch {
        break;
      }
      if (held.length > transfer.TRANSFERS_PER_NODE) break;
    }
    const before = transfer.transferTiming.panelWaitMs;
    transfer.transferTiming.panelWaitMs = 300;
    try {
      const server = await create(r.nodeId);
      const onNode = path.join(r.data, "servers", `proj-${server.identifier}`, "pack.mrpack");
      expect(sha(await readFile(onNode))).toBe(sha(pack));
    } finally {
      transfer.transferTiming.panelWaitMs = before;
      for (const one of held) one.close();
    }
  });
});

describe("a node that is not there", () => {
  it("fails every file call at once, and opens no transfer", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r);
    r.stop.abort();
    presence.forget(r.nodeId);
    for (const call of [
      () => host.files.tree(ref),
      () => host.files.upload(ref, "a.bin", new Uint8Array([1])),
      () => host.files.download(ref, "a.bin"),
      () => host.addons.list(ref, "mods"),
      () => host.serverDir.remove(ref),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    }
    expect(bulk.transferCount(r.nodeId)).toBe(0);
  });

  it("ends a download when the node is revoked in the middle of it", async () => {
    const r = await nodeRunning();
    const { ref, host } = await serverOn(r, { "big.bin": randomBytes(30 * MiB) });
    const down = await host.files.download(ref, "big.bin");
    const reader = down.stream.getReader();
    await reader.read();
    await nodes.revokeNode(r.nodeId, OWNER);
    await expect(
      (async () => {
        for (;;) if ((await reader.read()).done) return;
      })(),
    ).rejects.toThrow();
  });
});
