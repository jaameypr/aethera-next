import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { guardHost } from "@/host/guard";
import { createLocalHost } from "@/host/local";
import { sizeInside } from "@/host/local/contained-file";
import { b64url, sha256 } from "@/host/protocol/codec";
import { NODE_HEADER, PIECE_HASH_HEADER } from "@/host/protocol/messages";
import { ASIDE_PREFIX, STAGING_PREFIX } from "@/host/paths";
import type { Host, ServerRef } from "@/host/types";
import { nodeMaker } from "./maker";

// A server's folder on its way from one node to another, with two runners,
// the panel's real routes (bulk pieces included) and real folders on both
// sides, in one process. Each transfer the panel opens for a move belongs to
// the one node it was opened for, in the one direction it was opened for,
// and only while it is open: another node that names it, or the same node
// after it closed, finds nothing there.

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let presence: typeof import("@/lib/nodes/presence");
let bulk: typeof import("@/lib/nodes/bulk");
let hosts: typeof import("@/lib/hosts");
let remote: typeof import("@/lib/nodes/remote-host");
let runner: typeof import("@/host/runner/runner");
let enrollment: typeof import("@/host/runner/enroll");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();
const bulkRoutes = {} as Record<"PUT" | "GET", Handler>;
const PANEL = "https://panel.test";
const OWNER = new mongoose.Types.ObjectId().toString();

/** Called as a piece request comes, before it is answered. */
let onPiece: ((method: "GET" | "PUT", transfer: string, index: number) => Promise<void> | void) | null = null;
/** What each node's runner last said it is: its session, as its requests carry it. */
const credentials = new Map<string, { authorization: string; node: string }>();

const route: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const headers = new Headers(init?.headers);
  const node = headers.get(NODE_HEADER);
  const authorization = headers.get("authorization");
  if (node && authorization) credentials.set(node, { node, authorization });
  const bulkPath = /^\/api\/runner\/bulk\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (bulkPath) {
    const method = (init?.method ?? "GET") as "GET" | "PUT";
    const [, id, index] = bulkPath;
    await onPiece?.(method, id, Number(index));
    return bulkRoutes[method](new NextRequest(url, init as never), { params: Promise.resolve({ transfer: id, index }) });
  }
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

/** As a real fetch: given up when its signal is aborted, whatever the other side still does. */
const routedFetch: typeof fetch = (input, init) => {
  const answer = route(input, init);
  const signal = init?.signal;
  if (!signal) return answer;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new DOMException("This operation was aborted", "AbortError"));
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", aborted, { once: true });
    answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
};

let root: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-transfer-orders-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "panel");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "panel-backups");
  await mkdir(process.env.AETHERA_DATA_DIR, { recursive: true });
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  presence = await import("@/lib/nodes/presence");
  bulk = await import("@/lib/nodes/bulk");
  hosts = await import("@/lib/hosts");
  remote = await import("@/lib/nodes/remote-host");
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");

  for (const [path, file] of [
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
    handlers.set(path, (await import(`@/app/api/runner/${file}/route`)).POST as Handler);
  }
  const pieceRoute = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  bulkRoutes.PUT = pieceRoute.PUT as unknown as Handler;
  bulkRoutes.GET = pieceRoute.GET as unknown as Handler;
}, 120_000);

const running: Running[] = [];

afterEach(() => {
  onPiece = null;
});

afterAll(async () => {
  for (const r of running) r.stop.abort();
  await Promise.all(running.map((r) => r.done?.catch(() => {})));
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  for (const r of running) await rm(r.stateDir, { recursive: true, force: true });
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
  nodeId: string;
  stateDir: string;
  data: string;
  stop: AbortController;
  logs: string[];
  done?: Promise<unknown>;
}

let counter = 0;

function nodeHost(data: string): Host {
  const dirOf = (projectKey: string, identifier: string) => path.join(data, "servers", `${projectKey}-${identifier}`);
  const local = createLocalHost({
    docker: {} as never,
    storage: {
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
  return guardHost(local);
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

async function nodeRunning(name: string): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker());
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-node-"));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  const data = path.join(root, `node-${++counter}`);
  await mkdir(path.join(data, "servers"), { recursive: true });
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
  await until(() => presence.isOnline(nodeId) && !presence.isFresh(nodeId) && credentials.has(nodeId));
  return r;
}

let nodeA: Running;
let nodeB: Running;

async function twoNodes() {
  nodeA ??= await nodeRunning("node-a");
  nodeB ??= await nodeRunning("node-b");
  return { a: nodeA, b: nodeB, hostA: hosts.hostFor({ host: nodeA.nodeId }), hostB: hosts.hostFor({ host: nodeB.nodeId }) };
}

async function serverOn(r: Running, files: Record<string, string | Uint8Array>) {
  const ref: ServerRef = { id: new mongoose.Types.ObjectId().toString(), projectKey: "proj", identifier: `mc${++counter}` };
  const dir = path.join(r.data, "servers", `proj-${ref.identifier}`);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return { ref, dir, folder: `proj-${ref.identifier}` };
}

const moveId = () => new mongoose.Types.ObjectId().toString();

/** A request for a piece of transfer `id`, as node `as` would make it. */
async function pieceAs(as: Running, method: "GET" | "PUT", id: string, index = 0): Promise<number> {
  const who = credentials.get(as.nodeId)!;
  const body = Buffer.from("not this folder");
  const init: RequestInit =
    method === "PUT"
      ? {
          method,
          headers: {
            authorization: who.authorization,
            [NODE_HEADER]: who.node,
            [PIECE_HASH_HEADER]: b64url(sha256(body)),
            "content-length": String(body.byteLength),
          },
          body,
        }
      : { method, headers: { authorization: who.authorization, [NODE_HEADER]: who.node } };
  const url = new URL(`${PANEL}/api/runner/bulk/${id}/${index}`);
  const res = await bulkRoutes[method](new NextRequest(url, init as never), {
    params: Promise.resolve({ transfer: id, index: String(index) }),
  });
  await res.body?.cancel().catch(() => {});
  return res.status;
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

function streamOf(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

const WORLD = {
  "server.properties": "motd=on its way\n",
  "world/level.dat": Buffer.alloc(3000, 1),
  "world/region/r.0.0.mca": Buffer.alloc(9 * 1024 * 1024, 2),
  "plugins/Some Plugin/config.yml": "größe: 1\n",
};

describe("a server's folder moved between two nodes", () => {
  it("arrives on the other node as it was listed, is put in place, and is set aside on the first", async () => {
    const { a, b, hostA, hostB } = await twoNodes();
    const { ref, dir, folder } = await serverOn(a, WORLD);
    const move = moveId();

    // Marked for the move first: only a folder that is the move's is set aside or taken out.
    await hostA.transfer.markServer(move, ref);
    expect(JSON.parse(await readFile(path.join(dir, ".aethera-move"), "utf-8"))).toEqual({
      move,
      project: ref.projectKey,
      identifier: ref.identifier,
    });
    const listed = await hostA.transfer.listServer(ref);
    expect(listed).toMatchObject({ files: 5, folders: 4, links: 0, others: 0 });
    const sent = await hostA.transfer.sendServer(ref, { panelWork: true });
    expect(sent.size).toBeNull();
    const got = await hostB.transfer.receiveServer(move, sent.stream, {
      expect: { entries: listed.files + listed.folders + listed.links, bytes: listed.bytes },
      by: { panelWork: true },
    });
    expect(got).toEqual({ entries: 9, bytes: listed.bytes });

    const arrived = await hostB.transfer.listReceived(move);
    expect(arrived.digest).toBe(listed.digest);
    expect(arrived.parts).toEqual(listed.parts);

    expect(await hostB.transfer.placeReceived(move, ref)).toEqual({ movedAside: null });
    expect(await readFile(path.join(b.data, "servers", folder, "plugins", "Some Plugin", "config.yml"), "utf-8")).toBe(
      "größe: 1\n",
    );
    expect(await readdir(path.join(b.data, "servers"))).toEqual([folder]);

    await hostA.transfer.setAside(move, folder);
    await hostA.transfer.setAside(move, folder);
    expect(await readdir(path.join(a.data, "servers"))).toEqual([`${ASIDE_PREFIX}${move}`]);
    expect(await hostA.transfer.asideSize(move)).toBeGreaterThanOrEqual(listed.bytes);
    await hostA.transfer.restoreAside(move, folder);
    expect(await readdir(path.join(a.data, "servers"))).toEqual([folder]);
    await hostA.transfer.setAside(move, folder);
    await hostA.transfer.removeAside(move);
    expect(await hostA.transfer.asideSize(move)).toBeNull();
    expect(await readdir(path.join(a.data, "servers"))).toEqual([]);
  }, 60_000);

  it("is taken out again on the node it was put on, and what arrived for another move is removed", async () => {
    const { a, b, hostA, hostB } = await twoNodes();
    const { ref, folder } = await serverOn(a, { "server.properties": "motd=back\n" });
    const move = moveId();
    await hostA.transfer.markServer(move, ref);
    const listed = await hostA.transfer.listServer(ref);
    const sent = await hostA.transfer.sendServer(ref, { panelWork: true });
    await hostB.transfer.receiveServer(move, sent.stream, {
      expect: { entries: listed.files + listed.folders + listed.links, bytes: listed.bytes },
      by: { panelWork: true },
    });
    await hostB.transfer.placeReceived(move, ref);
    // Not the move's on node B (marked for another one): left where it is.
    await expect(hostB.transfer.withdrawPlaced(moveId(), ref)).rejects.toMatchObject({
      code: "REFUSED",
      message: expect.stringMatching(/^The folder is not this move's: /),
    });
    expect(await readdir(path.join(b.data, "servers"))).toContain(folder);
    await hostB.transfer.withdrawPlaced(move, ref);
    await hostB.transfer.withdrawPlaced(move, ref);
    expect(await readdir(path.join(b.data, "servers"))).not.toContain(folder);

    const other = moveId();
    const again = await hostA.transfer.sendServer(ref, { panelWork: true });
    await hostB.transfer.receiveServer(other, again.stream, {
      expect: { entries: listed.files + listed.folders + listed.links, bytes: listed.bytes },
      by: { panelWork: true },
    });
    expect(await readdir(path.join(b.data, "servers"))).toContain(`${STAGING_PREFIX}${other}`);
    await hostB.transfer.discardReceived(other);
    expect(await readdir(path.join(b.data, "servers"))).not.toContain(`${STAGING_PREFIX}${other}`);
    await expect(hostB.transfer.listReceived(other)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // The source's folder is where it was.
    expect(await readFile(path.join(a.data, "servers", folder, "server.properties"), "utf-8")).toBe("motd=back\n");
  }, 60_000);

  it("refuses more than the source's listing said, and keeps nothing of it on the node", async () => {
    const { a, b, hostA, hostB } = await twoNodes();
    const { ref } = await serverOn(a, WORLD);
    const move = moveId();
    const sent = await hostA.transfer.sendServer(ref, { panelWork: true });
    await expect(
      hostB.transfer.receiveServer(move, sent.stream, { expect: { entries: 8, bytes: 1000 }, by: { panelWork: true } }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(REFUSED|TOO_LARGE)$/) });
    expect(await readdir(path.join(b.data, "servers"))).not.toContain(`${STAGING_PREFIX}${move}`);
  }, 60_000);

  it("names an archive on a node by its size and SHA-256", async () => {
    const { a, hostA } = await twoNodes();
    const { ref } = await serverOn(a, { "server.properties": "x\n" });
    const archive = Buffer.from("an archive, as far as this test cares");
    await mkdir(path.join(a.data, "backups", ref.id), { recursive: true });
    await writeFile(path.join(a.data, "backups", ref.id, "one.tar.gz"), archive);
    expect(await hostA.transfer.checksumArchive(`${ref.id}/one.tar.gz`)).toEqual({
      size: archive.byteLength,
      sha256: createHash("sha256").update(archive).digest("hex"),
    });
    await expect(hostA.transfer.checksumArchive(`${ref.id}/none.tar.gz`)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(hostA.transfer.checksumArchive("../one.tar.gz")).rejects.toMatchObject({ code: "REFUSED" });
  }, 60_000);
});

describe("the transfers of a move", () => {
  it("the transfer the panel opened for node A's send is refused when node B fetches or puts it, and a second use after it closed is refused", async () => {
    const { a, b, hostA } = await twoNodes();
    const { ref } = await serverOn(a, WORLD);
    let id: string | null = null;
    const strangers: number[] = [];
    onPiece = async (method, transfer, index) => {
      if (method !== "PUT" || index !== 0 || id) return;
      id = transfer;
      // While node A's first piece is on its way: node B names the same transfer.
      strangers.push(await pieceAs(b, "PUT", transfer), await pieceAs(b, "GET", transfer));
      // Node A in the other direction.
      strangers.push(await pieceAs(a, "GET", transfer));
    };

    const sent = await hostA.transfer.sendServer(ref, { panelWork: true });
    const tar = await bytesOf(sent.stream);
    expect(tar.byteLength).toBeGreaterThan(9 * 1024 * 1024);
    expect(id).not.toBeNull();
    expect(strangers).toEqual([404, 404, 404]);

    await until(() => bulk.findTransfer(id!, 0, a.nodeId, "upload") === null);
    expect(await pieceAs(a, "PUT", id!)).toBe(404);
    expect(await pieceAs(a, "PUT", id!, 1)).toBe(404);
    expect(await pieceAs(b, "PUT", id!)).toBe(404);
  }, 60_000);

  it("the transfer the panel opened for node B's receive is refused when node A fetches it, and a second fetch after it closed is refused", async () => {
    const { a, b, hostA, hostB } = await twoNodes();
    const { ref } = await serverOn(a, WORLD);
    const listed = await hostA.transfer.listServer(ref);
    const tar = await bytesOf((await hostA.transfer.sendServer(ref, { panelWork: true })).stream);

    let id: string | null = null;
    const strangers: number[] = [];
    onPiece = async (method, transfer, index) => {
      if (method !== "GET" || index !== 0 || id) return;
      id = transfer;
      strangers.push(await pieceAs(a, "GET", transfer), await pieceAs(a, "PUT", transfer));
      // Node B, the other way.
      strangers.push(await pieceAs(b, "PUT", transfer));
    };

    const move = moveId();
    await hostB.transfer.receiveServer(move, streamOf(tar), {
      expect: { entries: listed.files + listed.folders + listed.links, bytes: listed.bytes },
      by: { panelWork: true },
    });
    expect(id).not.toBeNull();
    expect(strangers).toEqual([404, 404, 404]);
    expect((await hostB.transfer.listReceived(move)).digest).toBe(listed.digest);

    expect(await pieceAs(b, "GET", id!)).toBe(404);
    expect(await pieceAs(b, "GET", id!, 1)).toBe(404);
    expect(await pieceAs(a, "GET", id!)).toBe(404);
    await hostB.transfer.discardReceived(move);
  }, 60_000);

  it("is not opened for a node that cannot be reached, and a stream given to it is let go of", async () => {
    const away = remote.createRemoteHost(new mongoose.Types.ObjectId().toString());
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        canceled = true;
      },
    });
    await expect(
      away.transfer.receiveServer(moveId(), stream, { expect: { entries: 1, bytes: 1 }, by: { panelWork: true } }),
    ).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect(canceled).toBe(true);
    const ref: ServerRef = { id: moveId(), projectKey: "proj", identifier: "gone" };
    await expect(away.transfer.sendServer(ref, { panelWork: true })).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    await expect(away.transfer.listServer(ref)).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    await expect(away.transfer.setAside(moveId(), "proj-gone")).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    await expect(away.transfer.markServer(moveId(), ref)).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
  });
});
