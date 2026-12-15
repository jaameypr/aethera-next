import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chown, mkdtemp, rm, writeFile } from "node:fs/promises";
import { signOrder } from "@/host/protocol/messages";
import type { PortList, PortSpec } from "@/host/protocol/cloudnet";
import type { HelperCall } from "@/host/cloudnet/helper-client";
import type { HelperAnswer, HelperRequest } from "@/host/cloudnet/helper/request";
import { nodeMaker } from "./maker";

// A CloudNet runner against the panel's real gateway, in one process: the
// runner's fetch is handed to the route handlers, its REST relay reaches a
// fake CloudNet on 127.0.0.1, and its root helper is a function. Adding and
// enrolling the node, the relay, a port, the servers orders it never takes,
// a panel restart, and revoking.

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let sessions: typeof import("@/lib/nodes/sessions");
let limits: typeof import("@/lib/nodes/limits");
let presence: typeof import("@/lib/nodes/presence");
let identity: typeof import("@/lib/nodes/identity");
let cloudnet: typeof import("@/lib/nodes/cloudnet.service");
let hosts: typeof import("@/lib/hosts");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let enrollment: typeof import("@/host/runner/enroll");
let cloudnetMain: typeof import("@/host/cloudnet/main");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();
const pieceRoutes = {} as Record<string, Handler>;

const PANEL = "https://panel.test";
const admin = new mongoose.Types.ObjectId().toString();

/** While true, the panel is down: every request fails as a connection that cannot be made. */
let panelDown = false;

const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== PANEL || panelDown) throw new TypeError(`fetch failed: ${url.origin}`);
  const piece = /^\/api\/runner\/bulk\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (piece) {
    const [, transfer, index] = piece;
    return pieceRoutes[init?.method ?? "GET"](new NextRequest(url, init as never), { params: Promise.resolve({ transfer, index }) });
  }
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

// --- A fake CloudNet: its auth and GET /api/v3/node ------------------------

const NODE_ANSWER = { node: { uniqueId: "Node-1" }, version: "4.0.0-RC17" };
let fake: http.Server;
let restPort = 0;
const restSeen: string[] = [];
/** A template's files, by the query that names one. */
const templateFiles = new Map<string, Buffer>();
const TEMPLATE = "/api/v3/template/local/Lobby/default/file";

function startFakeCloudnet(): Promise<void> {
  fake = http.createServer((req, res) => {
    restSeen.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && req.url === "/api/v3/auth") {
      const basic = `Basic ${Buffer.from("aethera:secret-password").toString("base64")}`;
      if (req.headers.authorization !== basic) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accessToken: { token: "fake.token", expiresIn: 3_600_000 } }));
      return;
    }
    if (req.headers.authorization !== "Bearer fake.token") {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" && req.url === "/api/v3/node") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(NODE_ANSWER));
      return;
    }
    const { pathname, search } = new URL(req.url!, "http://cloudnet.test");
    if (req.method === "POST" && pathname === `${TEMPLATE}/create`) {
      const parts: Buffer[] = [];
      req.on("data", (part: Buffer) => parts.push(part));
      req.on("end", () => {
        templateFiles.set(search, Buffer.concat(parts));
        res.writeHead(204).end();
      });
      return;
    }
    if (req.method === "GET" && pathname === `${TEMPLATE}/download` && templateFiles.has(search)) {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(templateFiles.get(search));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) =>
    fake.listen(0, "127.0.0.1", () => {
      restPort = (fake.address() as AddressInfo).port;
      resolve();
    }),
  );
}

// --- A fake root helper ------------------------------------------------------

const FIXED: PortList["fixed"] = [
  { port: 22, proto: "tcp", reason: "ssh" },
  { port: 25565, proto: "tcp", reason: "proxy" },
];
let opened: PortSpec[] = [];
let helperAsked: HelperRequest[] = [];
/** When set, an openPort waits for it before it is done. */
let helperGate: Promise<void> | null = null;

async function helperAnswer(r: HelperRequest): Promise<HelperAnswer> {
  helperAsked.push(r);
  if (r.verb === "restart") return { ok: true, state: "restarting" };
  if (r.verb === "openPort") {
    if (helperGate) await helperGate;
    if (!opened.some((p) => p.port === r.port && p.proto === r.proto)) opened.push({ port: r.port, proto: r.proto });
  }
  if (r.verb === "closePort") opened = opened.filter((p) => !(p.port === r.port && p.proto === r.proto));
  return { ok: true, ports: { opened: [...opened], fixed: FIXED } };
}

/** As askHelper: the answer, and its connection closed with it. */
async function fakeHelper(r: HelperRequest): Promise<HelperCall> {
  return { answer: await helperAnswer(r), closed: Promise.resolve() };
}

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  outbox = await import("@/lib/nodes/outbox");
  sessions = await import("@/lib/nodes/sessions");
  limits = await import("@/lib/nodes/limits");
  presence = await import("@/lib/nodes/presence");
  identity = await import("@/lib/nodes/identity");
  cloudnet = await import("@/lib/nodes/cloudnet.service");
  hosts = await import("@/lib/hosts");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  enrollment = await import("@/host/runner/enroll");
  cloudnetMain = await import("@/host/cloudnet/main");
  await NodeModel.syncIndexes();

  for (const [route, file] of [
    ["/api/runner/enroll", "enroll"],
    ["/api/runner/session/challenge", "session/challenge"],
    ["/api/runner/session", "session"],
    ["/api/runner/channel", "channel"],
    ["/api/runner/orders", "orders"],
    ["/api/runner/heartbeat", "heartbeat"],
    ["/api/runner/answer", "answer"],
  ] as const) {
    handlers.set(route, (await import(`@/app/api/runner/${file}/route`)).POST as Handler);
  }
  const bulk = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  pieceRoutes.GET = bulk.GET as unknown as Handler;
  pieceRoutes.PUT = bulk.PUT as unknown as Handler;
  await startFakeCloudnet();
});

afterAll(async () => {
  await new Promise<void>((resolve) => fake.close(() => resolve()));
  await mongoose.disconnect();
  await mongo.stop();
});

let stateDir: string;
let configPath: string;
let stop: AbortController;
let logs: string[];
let running: Promise<void>[] = [];

/**
 * The CloudNet runner refuses root, and these tests run as root in a Linux
 * container: they act as the user they run as where that is not root, or
 * else as 1000 (root's files pass the config's owner check anyway).
 */
const realGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
const NOT_ROOT = ((uid) => (uid !== undefined && uid !== 0 ? uid : 1000))(process.getuid?.());

beforeEach(async () => {
  if (realGetuid) Object.defineProperty(process, "getuid", { value: () => NOT_ROOT, configurable: true, writable: true });
  await NodeModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  await mongoose.connection.collection("networks").deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  cloudnet.forgetHelperLocks();
  panelDown = false;
  opened = [];
  helperAsked = [];
  helperGate = null;
  restSeen.length = 0;
  templateFiles.clear();
  stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-cloudnet-program-"));
  configPath = path.join(stateDir, "cloudnet.json");
  await writeFile(
    configPath,
    JSON.stringify({
      // One that is there, as its disk's free space is looked at; on Windows without the drive.
      cloudnetDir: stateDir.replace(/^[A-Za-z]:/, "").replaceAll("\\", "/"),
      restUrl: `http://127.0.0.1:${restPort}`,
      cloudnetVersion: "4.0.0-RC17",
      proxyPort: 25565,
      sshPorts: [22],
      nodePort: 1410,
      restPort,
      wireguardPort: 51820,
      eulaAcceptedAt: "2026-12-13T10:00:00Z",
    }),
    { mode: 0o644 },
  );
  stop = new AbortController();
  logs = [];
  running = [];
});

async function stopRunners(): Promise<void> {
  stop.abort();
  const stopped = Promise.allSettled(running);
  let late: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_, reject) => {
    late = setTimeout(() => reject(new Error(`A runner did not stop. It said:\n${logs.join("\n")}`)), 15_000);
  });
  try {
    await Promise.race([stopped, hung]);
  } finally {
    clearTimeout(late);
  }
}

afterEach(async () => {
  helperGate = null;
  await stopRunners();
  presence.forgetAll();
  outbox.dropAll();
  await rm(stateDir, { recursive: true, force: true });
  if (realGetuid) Object.defineProperty(process, "getuid", realGetuid);
});

const TIMING = {
  heartbeatMs: 200,
  renewMs: 1_000,
  firstLineMs: 300,
  readTimeoutMs: 2_000,
  backoffMinMs: 50,
  backoffMaxMs: 200,
  refusedWaitMs: 200,
  stopWaitMs: 500,
};

/** Adds a CloudNet node in a new network and enrolls its runner, as the install does. */
async function enrolled(name = "lobby") {
  const { createNetwork } = await import("@/lib/networks/network.service");
  const network = await createNetwork("Main", "main", await nodeMaker(admin));
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker(admin), { role: "cloudnet", network: { id: network.id } });
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch, role: "cloudnet" });
  // The REST credentials the install created, which only the runner reads.
  const creds = path.join(stateDir, "cloudnet-rest.json");
  await writeFile(creds, JSON.stringify({ user: "aethera", password: "secret-password" }), { mode: 0o600 });
  // They are the runner's user's own: when the tests run as root, that is the user they act as.
  if (realGetuid && process.geteuid?.() === 0) await chown(creds, NOT_ROOT, NOT_ROOT);
  return nodeId;
}

function start() {
  const run = cloudnetMain.runCloudnet({
    stateDir,
    configPath,
    fetch: routedFetch,
    signal: stop.signal,
    timing: TIMING,
    helper: fakeHelper,
    log: (line) => logs.push(line),
  });
  running.push(run);
  // Its end shows in what it said, should a test time out.
  run.catch((err) => logs.push(`The runner ended: ${err instanceof Error ? err.message : String(err)}`));
}

async function until<T>(check: () => Promise<T | undefined | false> | T | undefined | false, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out. Runner said:\n${logs.join("\n")}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A node that is online, with its CloudNet version noted. */
async function online(nodeId: string) {
  return until(async () => {
    const doc = await NodeModel.findById(nodeId).lean();
    return presence.isOnline(nodeId) && doc?.cloudnetVersion ? doc : undefined;
  });
}

async function failure(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (err) {
    return err as { code?: string; message: string };
  }
  throw new Error("expected a failure");
}

describe("a CloudNet runner through the real gateway", () => {
  it("enrolls as a CloudNet node and comes online with its CloudNet version", async () => {
    const nodeId = await enrolled();
    start();
    const doc = await online(nodeId);
    expect(doc).toMatchObject({ role: "cloudnet", state: "active", cloudnetVersion: "4.0.0-RC17" });
    // A CloudNet runner is not on the servers lists.
    expect(await nodes.listNodeIdsOnline()).toEqual([]);
  });

  it("relays GET /api/v3/node to CloudNet with its own token, and answers what CloudNet said", async () => {
    const nodeId = await enrolled();
    start();
    await online(nodeId);
    const answer = await cloudnet.cloudnetRest(nodeId, { method: "GET", path: "/api/v3/node", query: {} });
    expect(answer).toMatchObject({ status: 200, contentType: "application/json" });
    expect(JSON.parse(answer.body)).toEqual(NODE_ANSWER);
    expect(restSeen).toEqual(["POST /api/v3/auth", "GET /api/v3/node"]);
  });

  it("writes a template's file and reads it again, its bytes in pieces through the panel", async () => {
    const nodeId = await enrolled();
    start();
    await online(nodeId);
    const bytes = new TextEncoder().encode("motd=hello\n");
    const query = { path: "server.properties" };
    const upload = { kind: "user-upload", userId: admin } as const;
    await cloudnet.cloudnetUpload(nodeId, { path: `${TEMPLATE}/create`, query }, bytes, bytes.byteLength, upload);
    expect(templateFiles.get("?path=server.properties")?.toString()).toBe("motd=hello\n");
    const got = await cloudnet.cloudnetDownload(nodeId, { path: `${TEMPLATE}/download`, query }, 1024, { kind: "user-download", userId: admin });
    expect(await new Response(got.stream).text()).toBe("motd=hello\n");
  });

  it("opens a port through the root helper, answers the list, and audits it asked for, then done", async () => {
    const nodeId = await enrolled();
    start();
    await online(nodeId);
    const list = await cloudnet.openNodePort(nodeId, { port: 25570, proto: "tcp" }, admin);
    expect(list).toEqual({ opened: [{ port: 25570, proto: "tcp" }], fixed: FIXED });
    expect(helperAsked).toEqual([{ verb: "openPort", port: 25570, proto: "tcp" }]);
    const port = { nodeId, nodeName: "lobby", port: 25570, proto: "tcp" };
    const logged = await ProjectLogModel.find({ projectKey: "_nodes", action: "NODE_PORT_OPENED" }).sort({ _id: 1 }).lean();
    expect(logged.map((l) => l.details)).toEqual([
      { ...port, result: "requested" },
      { ...port, request: logged[0]._id.toString() },
    ]);
    // A port the runner keeps for SSH is refused there, before the helper is asked: logged as refused.
    expect(await failure(cloudnet.closeNodePort(nodeId, { port: 25565, proto: "tcp" }, admin))).toMatchObject({
      code: "FIXED_PORT",
    });
    expect(helperAsked).toHaveLength(1);
    const closed = await ProjectLogModel.find({ action: "NODE_PORT_CLOSED" }).sort({ _id: 1 }).lean();
    expect(closed.map((l) => (l.details as { result?: string; error?: string }))).toMatchObject([
      { port: 25565, proto: "tcp", result: "requested" },
      { port: 25565, proto: "tcp", result: "refused", error: "FIXED_PORT" },
    ]);
  });

  it("is never given a servers order: the panel refuses it before the outbox", async () => {
    const nodeId = await enrolled();
    start();
    const doc = await online(nodeId);
    let given = 0;
    const stopListening = outbox.subscribe(nodeId, () => given++);
    try {
      const host = hosts.hostFor({ host: nodeId });
      expect(await failure(host.containers.list())).toMatchObject({ name: "HostError", code: "WRONG_ROLE" });
      expect(outbox.pendingCount(nodeId)).toBe(0);
      expect(given).toBe(0);
    } finally {
      stopListening();
    }
    expect(doc.role).toBe("cloudnet");
  });

  it("refuses a servers order that reaches it anyway, signed by the panel, with WRONG_ROLE", async () => {
    const nodeId = await enrolled();
    start();
    await online(nodeId);
    // Pushed into the outbox by hand, past sendOrder's check: the runner is the last line.
    const panel = await identity.getPanelIdentity();
    await outbox.sendOrder(nodeId, "node.uptime", {}); // the outbox holds a block of order ids now
    const s = globalThis.aetheraRunnerOutbox!;
    const id = s.ids!.next++;
    const order = { id, type: "containers.list" as const, args: {}, nodeId, generation: panel.generation, issuedAt: Date.now() };
    const answered = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer")), 8_000);
      const b = s.boxes.get(nodeId)!;
      b.pending.set(id, {
        id,
        type: "containers.list",
        sealFor: (session: string) => signOrder(panel.privateKey, { ...order, session }),
        resolve,
        reject,
        timer,
      });
      for (const listener of [...b.listeners]) listener({ id, sealFor: b.pending.get(id)!.sealFor });
    });
    expect(await failure(answered)).toMatchObject({ name: "OrderError", code: "WRONG_ROLE" });
    // It answers the next order as before.
    await expect(outbox.sendOrder(nodeId, "node.uptime", {})).resolves.toBeTruthy();
  });

  it("comes back after the panel restarted, and an order given before is carried out once", async () => {
    const nodeId = await enrolled();
    start();
    await online(nodeId);

    // An open the helper is busy with when the panel goes away.
    let release!: () => void;
    helperGate = new Promise<void>((resolve) => (release = resolve));
    const given = outbox.sendOrder(nodeId, "cloudnet.openPort", { port: 25571, proto: "tcp" }).catch((err) => err);
    await until(() => helperAsked.some((r) => r.verb === "openPort"));

    // The panel restarts: its routes are gone a while, and it loses its sessions, connections and orders.
    panelDown = true;
    sessions.resetSessions();
    outbox.dropAll();
    presence.forgetAll();
    expect(await given).toMatchObject({ name: "OrderError" });
    release();
    await new Promise((r) => setTimeout(r, 3_000));
    panelDown = false;

    await until(() => presence.isOnline(nodeId), 10_000);
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 8_000)).resolves.toMatchObject({
      cloudnetVersion: "4.0.0-RC17",
    });
    // Carried out once: the helper opened it once, and it is open.
    expect(helperAsked.filter((r) => r.verb === "openPort")).toEqual([{ verb: "openPort", port: 25571, proto: "tcp" }]);
    expect(await cloudnet.listNodePorts(nodeId)).toEqual({ opened: [{ port: 25571, proto: "tcp" }], fixed: FIXED });
  });

  it("is cut off when the node is revoked, and stays out", async () => {
    const nodeId = await enrolled();
    start();
    await online(nodeId);
    await nodes.revokeNode(nodeId, admin);
    await until(() => logs.some((l) => /The panel revoked this node/.test(l)));
    // It says how a CloudNet node is taken off its machine: there is no container to remove.
    expect(logs.join("\n")).toContain("--role cloudnet --uninstall");
    expect(logs.join("\n")).not.toContain("docker");
    expect(presence.isOnline(nodeId)).toBe(false);
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 600)).rejects.toThrow(/not active/);
    expect(await failure(cloudnet.listNodePorts(nodeId))).toMatchObject({ statusCode: 404 });
    // A while later it is still out.
    await new Promise((r) => setTimeout(r, 600));
    expect(presence.isOnline(nodeId)).toBe(false);
  });
});
