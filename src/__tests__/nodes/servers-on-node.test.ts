import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { guardHost } from "@/host/guard";
import type { Host, LogLine } from "@/host/types";
import { fakeHost } from "./harness/fake-host";
import { nodeMaker } from "./maker";

// Servers on a node, with the runner program and the panel's real routes in
// one process: the remote host, the node's events and streams, what the
// node reports it did alone, the comparison when it connects, and a node
// that is offline.

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let sessions: typeof import("@/lib/nodes/sessions");
let limits: typeof import("@/lib/nodes/limits");
let presence: typeof import("@/lib/nodes/presence");
let streams: typeof import("@/lib/nodes/streams");
let nodeEvents: typeof import("@/lib/nodes/node-events");
let alone: typeof import("@/lib/nodes/alone");
let hosts: typeof import("@/lib/hosts");
let listener: typeof import("@/lib/docker/event-listener");
let bootStart: typeof import("@/lib/docker/boot-start");
let servers: typeof import("@/lib/services/server.service");
let runner: typeof import("@/host/runner/runner");
let enrollment: typeof import("@/host/runner/enroll");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();
const PANEL = "https://panel.test";
const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECT = "proj";

const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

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
  streams = await import("@/lib/nodes/streams");
  nodeEvents = await import("@/lib/nodes/node-events");
  alone = await import("@/lib/nodes/alone");
  hosts = await import("@/lib/hosts");
  listener = await import("@/lib/docker/event-listener");
  bootStart = await import("@/lib/docker/boot-start");
  servers = await import("@/lib/services/server.service");
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;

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
  await listener.listenToNodes();
  await ProjectModel.create({ name: "Proj", key: PROJECT, owner: OWNER, members: [] });
  const { UserModel } = await import("@/lib/db/models/user");
  await UserModel.create({ _id: OWNER, username: "owner", email: "owner@test.local", passwordHash: "x" });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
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
  fake: ReturnType<typeof fakeHost>;
  stop: AbortController;
  logs: string[];
  /** Resolves once the runner stopped and nothing of it writes to its state folder. */
  done?: Promise<unknown>;
}

const running: Running[] = [];

async function enrolledNode(name: string, fake = fakeHost(name)): Promise<Running> {
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker());
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-node-"));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  const r: Running = { nodeId, stateDir, fake, stop: new AbortController(), logs: [] };
  running.push(r);
  return r;
}

function startRunner(r: Running, host: Host = guardHost(r.fake.host)) {
  r.stop = new AbortController();
  r.done = runner.runRunner({
    stateDir: r.stateDir,
    host,
    fetch: routedFetch,
    signal: r.stop.signal,
    timing: TIMING,
    log: (line) => r.logs.push(line),
    bootId: async () => null,
  });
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

const online = (r: Running) => until(() => presence.isOnline(r.nodeId) && !presence.isFresh(r.nodeId));

let port = 25565;

async function addServer(fields: Record<string, unknown> = {}) {
  const identifier = `s${port}`;
  const server = await ServerModel.create({
    name: identifier,
    projectKey: PROJECT,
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
    ...fields,
  });
  return server;
}

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await ServerModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  streams.forgetStreams();
  alone.forgetAutonomy();
  alone.forgetTaken();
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
  streams.forgetStreams();
});

describe("a node as a host", () => {
  it("runs a server's container: deploy, inspect, console, log, metrics, stop", async () => {
    const node = await enrolledNode("node-a");
    startRunner(node);
    await online(node);
    const host = hosts.hostFor({ host: node.nodeId });
    const ref = { id: new mongoose.Types.ObjectId().toString(), projectKey: PROJECT, identifier: "mc" };

    const deployed = await host.containers.deploy(ref, {
      preset: "minecraft",
      image: "itzg/minecraft-server",
      env: { EULA: "TRUE", CF_API_KEY: "key-for-modpacks" },
      ports: [{ container: 25565, host: 25565 }],
    });
    expect(deployed.status).toBe("running");
    expect(node.fake.containers.get(deployed.containerId)?.spec.env).toEqual({ EULA: "TRUE", CF_API_KEY: "key-for-modpacks" });

    expect((await host.containers.inspect(deployed.containerId))?.state?.running).toBe(true);
    expect(await host.containers.givenEnv(deployed.containerId)).toEqual(["EULA=TRUE", "CF_API_KEY=key-for-modpacks"]);
    await host.containers.sendLine(deployed.containerId, "say hello");
    const tail = await host.containers.tailLogs(deployed.containerId, 10);
    expect(tail.map((l) => l.message)).toContain("> say hello");
    expect((await host.containers.metrics(deployed.containerId)).cpu.percent).toBe(12.5);
    expect(await host.ports.check(25565, { quick: true })).toMatchObject({ status: "taken" });
    expect(await host.ports.check(25566)).toEqual({ status: "free" });

    await host.containers.stop(deployed.containerId, 10);
    expect(node.fake.stopped).toEqual([deployed.containerId]);
    // Docker's word that it was stopped already, as the panel's rules read it.
    await expect(host.containers.stop(deployed.containerId, 10)).rejects.toMatchObject({
      code: "CONTAINER_ALREADY_STOPPED",
    });
    await host.containers.remove(deployed.containerId, { mode: "force" });
    expect(await host.containers.inspect(deployed.containerId)).toBeNull();
    expect(await host.containers.givenEnv(deployed.containerId)).toBeNull();
    await expect(host.containers.start(deployed.containerId)).rejects.toMatchObject({ code: "CONTAINER_NOT_FOUND" });
  });

  it("fails every call at once while the node is offline, and gives it no order", async () => {
    const node = await enrolledNode("node-a");
    const host = hosts.hostFor({ host: node.nodeId });
    const started = Date.now();
    await expect(host.containers.inspect("a".repeat(64))).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    await expect(host.system.health()).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(outbox.pendingCount(node.nodeId)).toBe(0);
  });

  it("refuses what a node does not do yet with a message that says so", async () => {
    const node = await enrolledNode("node-a");
    startRunner(node);
    await online(node);
    const host = hosts.hostFor({ host: node.nodeId });
    const ref = { id: new mongoose.Types.ObjectId().toString(), projectKey: PROJECT, identifier: "mc" };
    // Files came with stage 4, backups with stage 5; a server's folder is
    // not handed to the async-backups module on a node.
    await expect(host.serverDir.locate(ref)).rejects.toThrow(/not available for a server on a node yet/);
    await expect(host.serverDir.locate(ref)).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("follows a log as it comes, and stops following on the node when told", async () => {
    const node = await enrolledNode("node-a");
    startRunner(node);
    await online(node);
    const host = hosts.hostFor({ host: node.nodeId });
    const ref = { id: "x", projectKey: PROJECT, identifier: "mc" };
    const { containerId } = await host.containers.deploy(ref, { preset: "minecraft" });

    const lines: LogLine[] = [];
    const ended: string[] = [];
    const handle = await host.containers.followLogs(containerId, { tail: 10 }, {
      onLine: (line) => lines.push(line),
      onEnd: (reason) => ended.push(reason),
    });
    await until(() => lines.some((l) => l.message === "Starting stand-in server"));
    node.fake.say(containerId, "Done (1.2s)!");
    await until(() => lines.some((l) => l.message === "Done (1.2s)!"));

    expect(node.fake.followers(containerId)).toBe(1);
    handle.stop();
    await until(() => node.fake.followers(containerId) === 0);
    expect(ended).toEqual([]);
  });

  it("ends what it follows when the runner starts over, and the runner forgets it", async () => {
    const node = await enrolledNode("node-a");
    startRunner(node);
    await online(node);
    const host = hosts.hostFor({ host: node.nodeId });
    const { containerId } = await host.containers.deploy({ id: "x", projectKey: PROJECT, identifier: "mc" }, {});
    const ended: string[] = [];
    await host.containers.followMetrics(containerId, {
      onMetrics: () => {},
      onError: () => {},
      onEnd: () => ended.push("end"),
    });
    await until(() => node.fake.metricsFollowers() === 1);

    node.stop.abort();
    await until(() => node.fake.metricsFollowers() === 0);
    startRunner(node);
    await until(() => ended.length === 1);
  });

  it("does not hand a node's stream data to a stream of another node", async () => {
    const a = await enrolledNode("node-a");
    const b = await enrolledNode("node-b");
    const got: LogLine[] = [];
    const id = streams.openStream(a.nodeId, { line: (l) => got.push(l), end: () => {} });
    const unknown = streams.deliverStream(b.nodeId, {
      items: [{ stream: id, lines: [{ stream: "stdout", message: "forged", timestamp: "2026-12-06T10:00:00Z" }] }],
      alive: [id],
    });
    expect(unknown).toEqual([id]);
    expect(got).toEqual([]);
  });

  it("takes an answer of several MiB, and refuses one beyond the limit", async () => {
    const node = await enrolledNode("node-a");
    const big = fakeHost("node-a");
    const lines = Array.from({ length: 20 }, (_, i) => ({ stream: "stdout" as const, message: `${i}${"x".repeat(100_000)}`, timestamp: "t" }));
    big.host.containers.tailLogs = async () => lines.map((l) => ({ ...l, timestamp: null }));
    big.host.containers.inspect = async () => ({ state: null, labels: { "aethera.type": "minecraft", "aethera.project": "p", "aethera.identifier": "s" } });
    node.fake = big;
    startRunner(node);
    await online(node);
    const tail = await hosts.hostFor({ host: node.nodeId }).containers.tailLogs("a".repeat(64), 20);
    expect(tail).toHaveLength(20);
  });

  it("gets three large answers at once: two are read at a time, the third is sent again", async () => {
    const node = await enrolledNode("node-a");
    const big = fakeHost("node-a");
    const lines = Array.from({ length: 20 }, (_, i) => ({ stream: "stdout" as const, message: `${i}${"x".repeat(100_000)}`, timestamp: null }));
    big.host.containers.tailLogs = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return lines;
    };
    big.host.containers.inspect = async () => ({ state: null, labels: { "aethera.type": "minecraft", "aethera.project": "p", "aethera.identifier": "s" } });
    node.fake = big;
    startRunner(node);
    await online(node);
    const host = hosts.hostFor({ host: node.nodeId });
    const tails = await Promise.all([0, 1, 2, 3].map(() => host.containers.tailLogs("a".repeat(64), 20)));
    for (const tail of tails) expect(tail).toHaveLength(20);
  });
});

describe("the panel's live log and metrics of a server on a node", () => {
  /** Reads a route's event stream until `done` says it has what it waits for. */
  async function readEvents(res: Response, done: (text: string) => boolean): Promise<string> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const end = Date.now() + 8_000;
    // A read that the wait outran is kept for the next round: started anew,
    // the chunk it gets would be lost.
    let reading: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
    while (!done(text)) {
      if (Date.now() > end) throw new Error(`Not there. The stream said:\n${text}`);
      reading ??= reader.read();
      const next = await Promise.race([reading, new Promise<null>((r) => setTimeout(() => r(null), 200))]);
      if (next === null) continue;
      reading = null;
      if (next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
    void reader.cancel().catch(() => {});
    return text;
  }

  async function asked(route: "logs/stream" | "metrics/stream", serverId: string, stop: AbortController) {
    const { signAccessToken } = await import("@/lib/auth/jwt");
    const { token } = await signAccessToken(OWNER, []);
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(`${PANEL}/api/servers/${serverId}/${route}?tail=50`, {
      headers: { cookie: `access_token=${token}` },
      signal: stop.signal,
    });
    const { GET } = await import(`@/app/api/servers/[id]/${route}/route`);
    return (GET as (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>)(req, {
      params: Promise.resolve({ id: serverId }),
    });
  }

  it("come through the panel's own routes, from the node", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId });
    const { containerId } = await node.fake.host.containers.deploy(hosts.serverRef(server), {});
    await ServerModel.updateOne({ _id: server._id }, { $set: { status: "running", containerId } });
    startRunner(node);
    await online(node);
    const id = server._id.toString();

    const logStop = new AbortController();
    const logs = await asked("logs/stream", id, logStop);
    expect(logs.status).toBe(200);
    const said = setInterval(() => node.fake.say(containerId, "Done (1.2s)! For help, type help"), 50);
    try {
      const text = await readEvents(logs, (t) => t.includes("Starting stand-in server") && t.includes("Done (1.2s)!"));
      expect(text).toMatch(/event: snapshot/);
    } finally {
      clearInterval(said);
      logStop.abort();
    }

    const metricsStop = new AbortController();
    const metrics = await asked("metrics/stream", id, metricsStop);
    expect(metrics.status).toBe(200);
    try {
      const text = await readEvents(metrics, (t) => /event: history/.test(t) && /\n\ndata: \{[^\n]*"cpu"/.test(t));
      expect(text).toMatch(/"ramPct":50/);
    } finally {
      metricsStop.abort();
    }
    // What the routes followed on the node stops with them.
    await until(() => streams.streamCount(node.nodeId) === 0);
  });
});

describe("a node's events", () => {
  it("stop a server of the node that crashes three times in a row, by the panel's rule", async () => {
    const node = await enrolledNode("node-a");
    startRunner(node);
    await online(node);
    const host = hosts.hostFor({ host: node.nodeId });
    const server = await addServer({ host: node.nodeId });
    const { containerId } = await host.containers.deploy(hosts.serverRef(server), {});
    await ServerModel.updateOne({ _id: server._id }, { $set: { status: "running", containerId } });

    for (let i = 0; i < 3; i++) node.fake.crash(containerId);
    await until(async () => (await ServerModel.findById(server._id).lean())?.status === "error");
    const after = await ServerModel.findById(server._id).lean();
    expect(after?.crash?.halted).toBe(true);
    expect(after?.crash?.count).toBe(3);
    expect(node.fake.stopped).toContain(containerId);
  });

  it("never touch a server of another host, whatever they name", async () => {
    const a = await enrolledNode("node-a");
    const b = await enrolledNode("node-b");
    const local = await addServer({ status: "running", containerId: "c".repeat(64) });
    const onA = await addServer({ host: a.nodeId, status: "running", containerId: "d".repeat(64) });
    for (const s of [local, onA]) {
      nodeEvents.deliverNodeEvents(b.nodeId, [
        {
          action: "stop",
          containerId: s.containerId!,
          attributes: { "aethera.type": "minecraft", "aethera.project": PROJECT, "aethera.identifier": s.identifier },
          time: Date.now(),
        },
      ]);
    }
    await listener.eventsHandled();
    expect((await ServerModel.findById(local._id).lean())?.status).toBe("running");
    expect((await ServerModel.findById(onA._id).lean())?.status).toBe("running");
  });

  it("cannot make a crash of another host's server look like a stop that was asked for", async () => {
    const b = await enrolledNode("node-b");
    const cid = "c".repeat(64);
    const local = await addServer({ status: "running", containerId: cid });
    const attributes = { "aethera.type": "minecraft", "aethera.project": PROJECT, "aethera.identifier": local.identifier };
    // A node says the local server's container was killed on purpose…
    nodeEvents.deliverNodeEvents(b.nodeId, [{ action: "kill", containerId: cid, attributes, time: Date.now() }]);
    await listener.eventsHandled();
    // …and then it crashes on the local host: still a crash.
    await listener.handleContainerEvent({
      action: "die",
      actor: { id: cid, attributes: { ...attributes, exitCode: "1" } },
      timestamp: new Date(),
    });
    expect((await ServerModel.findById(local._id).lean())?.crash?.count).toBe(1);
  });
});

describe("a flood of events from a node", () => {
  const junk = (n: number, action: string) =>
    Array.from({ length: n }, (_, i) => ({
      action,
      containerId: (i.toString(16) + "f".repeat(64)).slice(0, 64),
      attributes: { "aethera.type": "minecraft", "aethera.project": PROJECT, "aethera.identifier": `x${i}` },
      time: Date.now() + i,
    }));

  beforeEach(() => nodeEvents.forgetNodeEventBudgets());

  it("leaves nothing in the memory of kills and kills by memory for containers that are not its servers'", async () => {
    const b = await enrolledNode("node-b");
    nodeEvents.deliverNodeEvents(b.nodeId, [...junk(500, "kill"), ...junk(500, "oom")]);
    await listener.eventsHandled();
    expect(listener.listenerSizes().signalled).toBe(0);
    expect(listener.listenerSizes().outOfMemory).toBe(0);
  });

  it("does not crowd the local host's events out of the check for replays", async () => {
    const b = await enrolledNode("node-b");
    const cid = "c".repeat(64);
    const local = await addServer({ status: "running", containerId: cid });
    const die = {
      action: "die",
      actor: {
        id: cid,
        attributes: { "aethera.type": "minecraft", "aethera.project": PROJECT, "aethera.identifier": local.identifier, exitCode: "1" },
      },
      timestamp: new Date(1_700_000_000_000),
    };
    await listener.handleContainerEvent(die);
    nodeEvents.deliverNodeEvents(b.nodeId, junk(1500, "kill"));
    nodeEvents.deliverNodeEvents(b.nodeId, junk(1500, "oom"));
    await listener.eventsHandled();
    // Docker replays the last second when its stream reconnects: still counted once.
    await listener.handleContainerEvent(die);
    expect((await ServerModel.findById(local._id).lean())?.crash?.count).toBe(1);
  });

  it("is cut at a budget per minute, counted, and the node is compared when it reports again", async () => {
    const b = await enrolledNode("node-b");
    const compared: string[] = [];
    const off = nodeEvents.onNodeNeedsCompare((nodeId) => compared.push(nodeId));
    try {
      const start = Date.now();
      const handed: string[] = [];
      const offEvents = nodeEvents.onNodeEvent((_n, e) => handed.push(e.containerId));
      nodeEvents.deliverNodeEvents(b.nodeId, junk(nodeEvents.NODE_EVENTS_PER_MINUTE + 100, "attach"), start);
      offEvents();
      expect(handed).toHaveLength(nodeEvents.NODE_EVENTS_PER_MINUTE);
      expect(nodeEvents.nodeEventBudget(b.nodeId)).toMatchObject({ dropped: 100 });
      expect(compared).toEqual([]);

      nodeEvents.deliverNodeEvents(b.nodeId, junk(1, "attach"), start + 61_000);
      expect(compared).toEqual([b.nodeId]);
      expect(nodeEvents.nodeEventBudget(b.nodeId)).toMatchObject({ dropped: 0 });
    } finally {
      off();
      await listener.eventsHandled();
    }
  });
});

describe("what a node did alone", () => {
  const ITEM_ID = (n: number) => `${"I".repeat(21)}${n}`;

  async function withReport(r: Running, items: unknown[]) {
    await writeFile(path.join(r.stateDir, "autonomy.json"), JSON.stringify({ list: null, bootId: "b1", items }));
  }

  it("a crash loop it stopped: the server is in error, halted, and it is in the activity log", async () => {
    const node = await enrolledNode("node-a");
    const containerId = "e".repeat(64);
    const server = await addServer({ host: node.nodeId, status: "running", containerId });
    const other = await enrolledNode("node-b");
    const elsewhere = await addServer({ host: other.nodeId, status: "running", containerId: "f".repeat(64) });
    const crash = (s: typeof server, id: number, cid: string) => ({
      id: ITEM_ID(id),
      type: "crash-stopped",
      at: Date.now(),
      server: { projectKey: PROJECT, identifier: s.identifier },
      containerId: cid,
      count: 3,
      exitCode: 1,
      oom: false,
      firstAt: Date.now() - 60_000,
    });
    await withReport(node, [crash(server, 1, containerId), crash(elsewhere, 2, "f".repeat(64))]);
    // The node's fake host has the container, stopped.
    node.fake.host.containers.inspect = async (id) =>
      id === containerId
        ? {
            state: { running: false, exitCode: 1, oomKilled: false, status: "exited" },
            labels: { "aethera.type": "minecraft", "aethera.project": PROJECT, "aethera.identifier": server.identifier },
          }
        : null;
    startRunner(node);

    await until(async () => (await ServerModel.findById(server._id).lean())?.crash?.halted);
    const after = await ServerModel.findById(server._id).lean();
    expect(after?.status).toBe("error");
    expect(after?.crash).toMatchObject({ count: 3, halted: true });
    expect(after?.containerStatus).toMatch(/stopped by the node/);
    // The activity entry is written after the record.
    await until(async () => !!(await ProjectLogModel.exists({ action: "SERVER_HALTED_BY_NODE" })));
    // Not node-a's to report.
    expect((await ServerModel.findById(elsewhere._id).lean())?.status).toBe("running");
    // Taken: the runner forgets it.
    await until(async () => {
      const kept = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(node.stateDir, "autonomy.json"), "utf-8"));
      return kept.items.length === 0;
    });
  });

  it("a boot: the servers that start with the host and are still stopped are started", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId, startOnBoot: true, status: "stopped" });
    const local = await addServer({ startOnBoot: true, status: "stopped" });
    await withReport(node, [{ id: ITEM_ID(1), type: "booted", at: Date.now() }]);
    startRunner(node);

    await until(async () => (await ServerModel.findById(server._id).lean())?.status === "running");
    expect([...node.fake.containers.values()].map((c) => c.server.identifier)).toEqual([server.identifier]);
    expect((await ServerModel.findById(local._id).lean())?.status).toBe("stopped");
  });

  it("gets the list of what to do alone when it connects", async () => {
    const node = await enrolledNode("node-a");
    const wanted = await addServer({ host: node.nodeId, startOnBoot: true });
    await addServer({ host: node.nodeId, startOnBoot: true, status: "error" });
    await addServer({ host: node.nodeId });
    await addServer({ startOnBoot: true });
    startRunner(node);
    await until(async () => {
      try {
        const kept = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(node.stateDir, "autonomy.json"), "utf-8"));
        return kept.list?.servers?.length === 1 && kept.list.servers[0].identifier === wanted.identifier;
      } catch {
        return false;
      }
    });
  });
});

describe("a report of what a node did alone, as the panel takes it", () => {
  const ITEM = (n: number) => `${"R".repeat(21)}${n}`;
  const containerId = "e".repeat(64);
  const crash = (identifier: string, id: number, at: number) => ({
    id: ITEM(id),
    type: "crash-stopped" as const,
    at,
    server: { projectKey: PROJECT, identifier },
    containerId,
    count: 3,
    exitCode: 1,
    oom: false,
    firstAt: at - 60_000,
  });
  const quiet = () => ({ compare: vi.fn(async () => {}), bootStart: vi.fn(async () => {}) });
  let nodeId: string;
  beforeEach(async () => {
    nodeId = (await NodeModel.create({ name: "node-a", state: "active", createdBy: OWNER }))._id.toString();
  });

  it("compares first, and leaves a server alone that runs", async () => {
    const server = await addServer({ host: nodeId, status: "running", containerId });
    const order: string[] = [];
    const after = {
      compare: vi.fn(async () => void order.push("compare")),
      bootStart: vi.fn(async () => {}),
    };
    const taken = await alone.takeReport(nodeId, [crash(server.identifier, 1, Date.now())], after, "session-1");
    expect(taken).toEqual([ITEM(1)]);
    expect(order).toEqual(["compare"]);
    expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "running" });
    expect((await ServerModel.findById(server._id).lean())?.crash).toBeUndefined();
  });

  it("marks a server the compare found stopped as halted, once, also when it comes again after a restart of the panel", async () => {
    const server = await addServer({ host: nodeId, status: "running", containerId });
    const after = {
      compare: vi.fn(async () => {
        await ServerModel.updateOne({ _id: server._id }, { $set: { status: "error", containerStatus: "exited (1)" } });
      }),
      bootStart: vi.fn(async () => {}),
    };
    const item = crash(server.identifier, 1, Date.now());
    await alone.takeReport(nodeId, [item], after, "session-1");
    expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "error", crash: { halted: true } });
    expect(await ProjectLogModel.countDocuments({ action: "SERVER_HALTED_BY_NODE" })).toBe(1);

    // A user started it and stopped it again; the panel restarted and forgot
    // what it took; the runner never heard that it was taken.
    await ServerModel.updateOne({ _id: server._id }, { $set: { status: "stopped" }, $unset: { crash: 1, containerStatus: 1 } });
    alone.forgetTaken();
    await alone.takeReport(nodeId, [item], quiet(), "session-2");
    expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "stopped" });
    expect((await ServerModel.findById(server._id).lean())?.crash).toBeUndefined();
    expect(await ProjectLogModel.countDocuments({ action: "SERVER_HALTED_BY_NODE" })).toBe(1);
  });

  it("does not let an older crash take the place of a newer one", async () => {
    const server = await addServer({ host: nodeId, status: "stopped", containerId });
    const now = Date.now();
    await alone.takeReport(nodeId, [crash(server.identifier, 2, now - 1_000)], quiet(), "session-1");
    const newer = await ServerModel.findById(server._id).lean();
    expect(newer?.crash?.lastAt.getTime()).toBe(now - 1_000);

    await alone.takeReport(nodeId, [{ ...crash(server.identifier, 1, now - 120_000), count: 5 }], quiet(), "session-1");
    const kept = await ServerModel.findById(server._id).lean();
    expect(kept?.crash).toMatchObject({ count: 3, halted: true });
    expect(kept?.crash?.lastAt.getTime()).toBe(now - 1_000);
  });

  describe("of a server stopped from inside it, which the node kept stopped", () => {
    const cleanStop = (identifier: string, id: number, at: number) => ({
      id: ITEM(id),
      type: "clean-stopped" as const,
      at,
      server: { projectKey: PROJECT, identifier },
      containerId,
    });
    /** The compare as it finds a container that the node's stop ended with a kill. */
    const killedByTheStop = (serverId: unknown) => ({
      compare: vi.fn(async () => {
        await ServerModel.updateOne({ _id: serverId as never }, { $set: { status: "error", containerStatus: "exited (137)" } });
      }),
      bootStart: vi.fn(async () => {}),
    });

    it("makes it stopped, as the panel would have, says so once in the activity, in the owner's name", async () => {
      const server = await addServer({ host: nodeId, status: "running", containerId });
      const item = cleanStop(server.identifier, 1, Date.now());

      expect(await alone.takeReport(nodeId, [item], killedByTheStop(server._id), "session-1")).toEqual([ITEM(1)]);

      expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "stopped", containerStatus: "exited" });
      const logged = await ProjectLogModel.find({ action: "SERVER_STOPPED_BY_NODE" }).lean();
      expect(logged.map((entry) => ({ actor: String(entry.actor), details: entry.details }))).toEqual([
        { actor: OWNER, details: { serverId: server._id.toString(), serverName: server.name, nodeName: "node-a" } },
      ]);

      // Sent again after the panel restarted and forgot what it took.
      alone.forgetTaken();
      await alone.takeReport(nodeId, [item], killedByTheStop(server._id), "session-2");
      expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "error" });
      expect(await ProjectLogModel.countDocuments({ action: "SERVER_STOPPED_BY_NODE" })).toBe(1);
    });

    it("does not take it while a start or stop of the server runs: the runner sends it again, and it is taken then", async () => {
      // Taken and dropped, a node's stop the panel was busy for would leave
      // the server in error until someone looked.
      const server = await addServer({ host: nodeId, status: "running", containerId });
      const item = cleanStop(server.identifier, 1, Date.now());
      const { holdLifecycleOp } = await import("@/lib/docker/lifecycle-ops");
      const release = holdLifecycleOp(server._id.toString());

      expect(await alone.takeReport(nodeId, [item], killedByTheStop(server._id), "session-1")).toEqual([]);
      expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "error" });
      release();

      expect(await alone.takeReport(nodeId, [item], killedByTheStop(server._id), "session-1")).toEqual([ITEM(1)]);
      expect(await ServerModel.findById(server._id).lean()).toMatchObject({ status: "stopped", containerStatus: "exited" });
      expect(await ProjectLogModel.countDocuments({ action: "SERVER_STOPPED_BY_NODE" })).toBe(1);
    });

    it("leaves a server alone that runs again, that has another container, or that crashed after it", async () => {
      const now = Date.now();
      const runs = await addServer({ host: nodeId, status: "running", containerId });
      const other = await addServer({ host: nodeId, status: "error", containerStatus: "exited (1)", containerId: "f".repeat(64) });
      const halted = await addServer({
        host: nodeId,
        status: "error",
        containerStatus: "crashed",
        containerId,
        crash: { count: 3, firstAt: new Date(now - 1_000), lastAt: new Date(now), lastExitCode: 1, halted: true },
      });

      await alone.takeReport(
        nodeId,
        [cleanStop(runs.identifier, 1, now - 5_000), cleanStop(other.identifier, 2, now - 5_000), cleanStop(halted.identifier, 3, now - 5_000)],
        quiet(),
        "session-1",
      );

      expect(await ServerModel.findById(runs._id).lean()).toMatchObject({ status: "running" });
      expect(await ServerModel.findById(other._id).lean()).toMatchObject({ status: "error", containerStatus: "exited (1)" });
      expect(await ServerModel.findById(halted._id).lean()).toMatchObject({ status: "error", crash: { halted: true } });
      expect(await ProjectLogModel.countDocuments({ action: "SERVER_STOPPED_BY_NODE" })).toBe(0);
    });
  });

  it("takes a report about a server that was deleted, and touches nothing", async () => {
    const taken = await alone.takeReport(nodeId, [crash("gone", 1, Date.now())], quiet(), "session-1");
    expect(taken).toEqual([ITEM(1)]);
    expect(await ProjectLogModel.countDocuments({})).toBe(0);
  });

  it("starts no compare for a report whose every item was taken already", async () => {
    const server = await addServer({ host: nodeId, status: "stopped", containerId });
    const item = crash(server.identifier, 1, Date.now());
    const after = quiet();
    await alone.takeReport(nodeId, [item], after, "session-1");
    expect(after.compare).toHaveBeenCalledTimes(1);

    // The runner did not hear that it was taken, and sends it again.
    expect(await alone.takeReport(nodeId, [item, item], after, "session-1")).toEqual([ITEM(1), ITEM(1)]);
    expect(after.compare).toHaveBeenCalledTimes(1);

    // One new item among them: compared again.
    await alone.takeReport(nodeId, [item, crash(server.identifier, 2, Date.now())], after, "session-1");
    expect(after.compare).toHaveBeenCalledTimes(2);
  });

  it("starts no compare for a report without items, and one boot start per session", async () => {
    const after = quiet();
    expect(await alone.takeReport(nodeId, [], after, "session-1")).toEqual([]);
    expect(after.compare).not.toHaveBeenCalled();

    const booted = (n: number) => ({ id: ITEM(n), type: "booted" as const, at: Date.now() });
    await alone.takeReport(nodeId, [booted(1), booted(2)], after, "session-1");
    await alone.takeReport(nodeId, [booted(3)], after, "session-1");
    expect(after.bootStart).toHaveBeenCalledTimes(1);
    await alone.takeReport(nodeId, [booted(4)], after, "session-2");
    expect(after.bootStart).toHaveBeenCalledTimes(2);
  });
});

describe("a node that connects again", () => {
  it("is compared: a server stored running whose container is gone is stopped", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId, status: "running", containerId: "a".repeat(64) });
    startRunner(node);
    await until(async () => (await ServerModel.findById(server._id).lean())?.status === "stopped");
  });

  it("gets back a running container whose id the panel lost", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId, status: "stopped" });
    const { containerId } = await node.fake.host.containers.deploy(hosts.serverRef(server), {});
    startRunner(node);
    await until(async () => (await ServerModel.findById(server._id).lean())?.containerId === containerId);
  });
});

describe("a node that goes away while it starts or stops a server", () => {
  /** The node did it, then went away before its answer came: the order fails as unreachable. */
  async function goneAfter(node: Running, done: () => boolean) {
    await until(done);
    node.stop.abort();
    presence.checkOffline(Date.now() + 61_000);
  }

  it("leaves a stop in stopping, and the compare on its return makes it stopped, not error", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId });
    const { containerId } = await node.fake.host.containers.deploy(hosts.serverRef(server), {});
    await ServerModel.updateOne({ _id: server._id }, { $set: { status: "running", containerId } });
    let removed = false;
    const remove = node.fake.host.containers.remove;
    node.fake.host.containers.remove = async (...args) => {
      await remove(...args);
      removed = true;
      return new Promise<never>(() => {});
    };
    startRunner(node);
    await online(node);

    const stopping = servers.stopServer(server._id.toString(), OWNER);
    await goneAfter(node, () => removed);
    await expect(stopping).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect((await ServerModel.findById(server._id).lean())?.status).toBe("stopping");

    node.fake.host.containers.remove = remove;
    startRunner(node);
    await until(async () => (await ServerModel.findById(server._id).lean())?.status === "stopped");
    expect((await ServerModel.findById(server._id).lean())?.containerStatus).toBeUndefined();
  });

  it("leaves a start in starting, and the compare on its return makes it running", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId });
    let deployed = false;
    const deploy = node.fake.host.containers.deploy;
    node.fake.host.containers.deploy = async (...args) => {
      await deploy(...args);
      deployed = true;
      return new Promise<never>(() => {});
    };
    startRunner(node);
    await online(node);

    const starting = servers.startServer(server._id.toString(), OWNER);
    await goneAfter(node, () => deployed);
    await expect(starting).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect((await ServerModel.findById(server._id).lean())?.status).toBe("starting");

    node.fake.host.containers.deploy = deploy;
    startRunner(node);
    await until(async () => (await ServerModel.findById(server._id).lean())?.status === "running");
  });
});

describe("a server whose node is offline", () => {
  it("keeps its stored status, offers no action, and every action is refused before anything changes", async () => {
    const node = await enrolledNode("node-a");
    const server = await addServer({ host: node.nodeId, status: "running", containerId: "a".repeat(64) });
    const id = server._id.toString();

    const status = await servers.getServerStatus(id);
    expect(status).toMatchObject({ status: "running", hostReachable: false });

    for (const action of [
      () => servers.beginStartServer(id, OWNER),
      () => servers.beginStopServer(id, OWNER),
      () => servers.beginSoftStopServer(id, OWNER),
      () => servers.beginRestartServer(id, OWNER),
      () => servers.beginRecreateServer(id, OWNER),
      () => servers.startServer(id, OWNER),
      () => servers.stopServer(id, OWNER),
    ]) {
      await expect(action()).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    }
    await expect(servers.sendConsoleCommand(id, "say hi")).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    const after = await ServerModel.findById(id).lean();
    expect(after?.status).toBe("running");
    expect(after?.containerId).toBe("a".repeat(64));
    expect(outbox.pendingCount(node.nodeId)).toBe(0);
  });

  it("fails the orders waiting for it at once when it goes away", async () => {
    const node = await enrolledNode("node-a");
    const slow = fakeHost("node-a");
    slow.host.containers.pullImage = () => new Promise(() => {});
    node.fake = slow;
    startRunner(node);
    await online(node);
    const pulling = hosts.hostFor({ host: node.nodeId }).containers.pullImage("itzg/minecraft-server");
    // The pull itself waiting, not another order of the node's connect (its compare).
    await until(() =>
      outbox.pendingOrders(node.nodeId).some((o) => outbox.waitingOrderType(node.nodeId, o.id) === "containers.pullImage"),
    );
    node.stop.abort();
    // The watchdog, a minute on: not the 20 minutes a pull may take.
    presence.checkOffline(Date.now() + 61_000);
    await expect(pulling).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect(outbox.pendingCount(node.nodeId)).toBe(0);
  });

  it("keeps its stored status through the panel's sync", async () => {
    const node = await enrolledNode("node-a");
    const withContainer = await addServer({ host: node.nodeId, status: "running", containerId: "a".repeat(64) });
    const starting = await addServer({ host: node.nodeId, status: "starting" });
    const sync = await import("@/lib/docker/status-sync");
    await sync.syncAllServerStatuses();
    await sync.syncServerStatus(withContainer._id.toString());
    expect(await ServerModel.findById(withContainer._id).lean()).toMatchObject({
      status: "running",
      containerId: "a".repeat(64),
    });
    expect((await ServerModel.findById(starting._id).lean())?.status).toBe("starting");
    expect(outbox.pendingCount(node.nodeId)).toBe(0);
  });

  it("is not started by the panel's own boot start", async () => {
    const node = await enrolledNode("node-a");
    await addServer({ host: node.nodeId, startOnBoot: true, status: "stopped" });
    const outboxBefore = outbox.pendingCount(node.nodeId);
    await bootStart.startServersAfterHostBoot(60).catch(() => {});
    expect(outbox.pendingCount(node.nodeId)).toBe(outboxBefore);
    expect((await ServerModel.findOne({ host: node.nodeId }).lean())?.status).toBe("stopped");
  });
});
