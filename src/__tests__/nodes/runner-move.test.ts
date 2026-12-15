import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { generateKeyPair, signBytes } from "@/host/protocol/keys";
import { b64url } from "@/host/protocol/codec";
import { INTERNAL_PANEL_URL, signAnnouncement, statement } from "@/host/protocol/messages";
import type { Host } from "@/host/types";
import { nodeMaker } from "./maker";

// Moving the panel (stage 7), as the runner program lives it, against the
// panel's real gateway in one process. Two machines are two addresses in the
// routed fetch, both handed to the same route handlers: the panel "on the new
// machine" is the same panel with its generation raised in the database, and
// the one that is gone fails with a network error. An address where a panel
// of a lower generation answers is a stand-in that signs its challenges with
// the panel's key.

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let sessions: typeof import("@/lib/nodes/sessions");
let limits: typeof import("@/lib/nodes/limits");
let presence: typeof import("@/lib/nodes/presence");
let identity: typeof import("@/lib/nodes/identity");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let PanelIdentityModel: typeof import("@/lib/db/models/panel-identity").PanelIdentityModel;
let runner: typeof import("@/host/runner/runner");
let enrollment: typeof import("@/host/runner/enroll");
let runnerState: typeof import("@/host/runner/state");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();

const PANEL = "https://panel.test";
const SECOND = "https://new.panel.test";
const INTERNAL = INTERNAL_PANEL_URL;
const ADDRESSES = [PANEL, SECOND, INTERNAL];
const CHALLENGE = "/api/runner/session/challenge";
const admin = new mongoose.Types.ObjectId().toString();
const CAPACITY = { memory: { total: 8e9, free: 3e9 }, cores: 2, disk: { data: { total: 1e11, free: 4e10 }, backup: null } };
const host = { system: { capacity: async () => CAPACITY } } as unknown as Host;

/** Addresses where nothing answers: a network error. */
const down = new Set<string>();
/** Addresses where something other than the panel's routes answers. */
const standIns = new Map<string, (url: URL, init: RequestInit | undefined) => Promise<Response>>();
/** Every request, in order: its address, route, and whether it opens a session (a challenge asked for without one). */
let asked: { origin: string; path: string; opening: boolean }[] = [];

const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const opening = url.pathname === CHALLENGE && !new Headers(init?.headers).has("authorization");
  asked.push({ origin: url.origin, path: url.pathname, opening });
  if (!ADDRESSES.includes(url.origin) || down.has(url.origin)) throw new TypeError(`fetch failed: ${url.origin}`);
  const standIn = standIns.get(url.origin);
  if (standIn) return standIn(url, init);
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  return handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A panel that answers challenges for `generation`, signed with `key` (the
 * panel's own unless another is given), and nothing else.
 */
function standIn(generation: number, key?: string) {
  return async (url: URL, init: RequestInit | undefined) => {
    if (url.pathname !== CHALLENGE) return json({ error: "Not here" }, 503);
    const { nodeId, nonce } = JSON.parse(String(init?.body)) as { nodeId: string; nonce: string };
    const challenge = b64url(randomBytes(48));
    const signer = key ?? (await identity.getPanelIdentity()).privateKey;
    const signature = signBytes(signer, statement("challenge", nodeId, nonce, challenge, generation));
    return json({ challenge, generation, signature }, 200);
  };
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
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  PanelIdentityModel = (await import("@/lib/db/models/panel-identity")).PanelIdentityModel;
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");
  runnerState = await import("@/host/runner/state");

  for (const [route, file] of [
    ["/api/runner/enroll", "enroll"],
    ["/api/runner/session/challenge", "session/challenge"],
    ["/api/runner/session", "session"],
    ["/api/runner/channel", "channel"],
    ["/api/runner/orders", "orders"],
    ["/api/runner/heartbeat", "heartbeat"],
    ["/api/runner/answer", "answer"],
    ["/api/runner/events", "events"],
  ] as const) {
    handlers.set(route, (await import(`@/app/api/runner/${file}/route`)).POST as Handler);
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let stateDir: string;
let stop: AbortController;
/** The runners a test started: each resolves once it stopped and left nothing behind. */
let running: Promise<void>[] = [];
let logs: string[];

beforeEach(async () => {
  await NodeModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  down.clear();
  standIns.clear();
  asked = [];
  stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-move-"));
  stop = new AbortController();
  logs = [];
  running = [];
});

/** Stops the runners and waits until they are done: nothing of theirs writes to the state folder after. */
async function stopRunners(): Promise<void> {
  stop.abort();
  let late: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_, reject) => {
    late = setTimeout(() => reject(new Error("A runner did not stop")), 15_000);
  });
  try {
    await Promise.race([Promise.allSettled(running), hung]);
  } finally {
    clearTimeout(late);
  }
  running = [];
}

afterEach(async () => {
  await stopRunners();
  presence.forgetAll();
  outbox.dropAll();
  await setGeneration(1);
  await rm(stateDir, { recursive: true, force: true });
});

const TIMING = {
  heartbeatMs: 200,
  renewMs: 1_000,
  firstLineMs: 300,
  readTimeoutMs: 2_000,
  backoffMinMs: 50,
  backoffMaxMs: 200,
  refusedWaitMs: 200,
  switchAfterFailures: 3,
};

async function enrolled(name = "node-a") {
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker(admin));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  return nodeId;
}

function start() {
  const run = runner.runRunner({
    stateDir,
    host,
    fetch: routedFetch,
    signal: stop.signal,
    timing: TIMING,
    log: (line) => logs.push(line),
  });
  running.push(run);
  run.catch(() => {});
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

const saved = () => runnerState.loadState(stateDir);
const connectedTo = (url: string) => logs.some((l) => l.startsWith(`Connected to ${url} `));
const hasPoint = async () => (await readdir(stateDir)).includes("point.json");
const point = (body: string) => writeFile(path.join(stateDir, "point.json"), body);

/** The panel's generation, as a restore on a new machine (or a resume) raises it. */
async function setGeneration(generation: number) {
  await PanelIdentityModel.updateOne({}, { generation });
  identity.forgetPanelIdentity();
}

/** The panel announces `url` to the node, as an order over its connection. */
async function announce(nodeId: string, url: string, generation = 1) {
  const panel = await identity.getPanelIdentity();
  const last = (await saved())!.lastAnnouncement!;
  return outbox.sendOrder(
    nodeId,
    "node.announce",
    { announcement: signAnnouncement(panel.privateKey, { url, generation, issuedAt: last.issuedAt + 1 }) },
    5_000,
  );
}

const version = (nodeId: string) => outbox.sendOrder(nodeId, "node.version", {}, 8_000);

describe("an announced address", () => {
  it("is kept, and not used while the panel answers at its address", async () => {
    const nodeId = await enrolled();
    start();
    await until(() => connectedTo(PANEL));

    await expect(announce(nodeId, SECOND)).resolves.toBeUndefined();
    expect(await saved()).toMatchObject({ panelUrl: PANEL, otherUrls: [SECOND], highestGeneration: 1 });

    await new Promise((r) => setTimeout(r, 600));
    await expect(version(nodeId)).resolves.toBeTruthy();
    expect(asked.filter((a) => a.origin === SECOND)).toEqual([]);
    expect(logs.filter((l) => /switch/i.test(l))).toEqual([]);
  });

  it("is switched to after the panel's address failed three times in a row, when its generation is higher", async () => {
    const nodeId = await enrolled();
    start();
    await until(() => connectedTo(PANEL));
    await announce(nodeId, SECOND);

    // The panel moves: the old machine is gone, the new one comes up with a higher generation.
    const from = asked.length;
    down.add(PANEL).add(SECOND);
    await setGeneration(2);
    down.delete(SECOND);

    await until(async () => (await saved())?.panelUrl === SECOND);
    expect(await saved()).toMatchObject({ panelUrl: SECOND, otherUrls: [PANEL], highestGeneration: 2 });
    expect(logs).toContain(`Switched to ${SECOND}: it shows the panel's key and generation 2, higher than 1.`);
    expect(logs.some((l) => l.includes(`${PANEL} failed 3 times in a row`))).toBe(true);

    // The lost connection was the first failure, two openings at the old address the others.
    const since = asked.slice(from);
    const first = since.findIndex((a) => a.origin === SECOND);
    expect(since.slice(0, first).filter((a) => a.origin === PANEL && a.opening)).toHaveLength(2);

    await expect(version(nodeId)).resolves.toBeTruthy();
    expect(connectedTo(SECOND)).toBe(true);
  });

  it("is not switched to when its generation is not higher", async () => {
    const nodeId = await enrolled();
    start();
    await until(() => connectedTo(PANEL));
    await announce(nodeId, SECOND);

    down.add(PANEL);
    const refused = await until(() => logs.find((l) => l.startsWith(`Did not switch to ${SECOND}`)));
    expect(refused).toMatch(/generation 1 is not higher than 1/);
    expect(asked.filter((a) => a.origin === SECOND && a.path === "/api/runner/session")).toEqual([]);
    expect(await saved()).toMatchObject({ panelUrl: PANEL, otherUrls: [SECOND], highestGeneration: 1 });

    // The panel comes back where it was, and the runner with it.
    down.delete(PANEL);
    await expect(version(nodeId)).resolves.toBeTruthy();
    expect((await saved())?.panelUrl).toBe(PANEL);
  });

  it("is not switched to when its challenge is not signed with the pinned key", async () => {
    const nodeId = await enrolled();
    start();
    await until(() => connectedTo(PANEL));
    await announce(nodeId, SECOND);

    standIns.set(SECOND, standIn(7, generateKeyPair().privateKeyPem));
    down.add(PANEL);
    const refused = await until(() => logs.find((l) => l.startsWith(`Did not switch to ${SECOND}`)));
    expect(refused).toMatch(/not signed .*key pinned/i);
    expect(await saved()).toMatchObject({ panelUrl: PANEL, otherUrls: [SECOND], highestGeneration: 1 });
  });
});

describe("a runner that switched", () => {
  async function switched() {
    const nodeId = await enrolled();
    const state = (await saved())!;
    await runnerState.saveState(stateDir, { ...state, panelUrl: SECOND, otherUrls: [PANEL], highestGeneration: 2 });
    await setGeneration(2);
    return nodeId;
  }

  it("refuses its old address when that one answers with a lower generation", async () => {
    await switched();
    standIns.set(PANEL, standIn(1));
    down.add(SECOND);
    start();

    const refused = await until(() => logs.find((l) => l.startsWith(`Did not switch to ${PANEL}`)));
    expect(refused).toMatch(/generation 1 is not higher than 2/);
    expect(await saved()).toMatchObject({ panelUrl: SECOND, otherUrls: [PANEL], highestGeneration: 2 });
    expect(asked.filter((a) => a.origin === PANEL && a.path === "/api/runner/session")).toEqual([]);
  });

  it("counts its own address answering with a lower generation as failing, and takes one that is higher", async () => {
    const nodeId = await switched();
    // Its own address now shows an older panel; the other, the panel restored once more.
    standIns.set(SECOND, standIn(1));
    await setGeneration(3);
    start();

    await until(async () => (await saved())?.panelUrl === PANEL);
    expect(logs.filter((l) => /generation 1 is lower than 2/.test(l))).toHaveLength(3);
    expect(logs).toContain(`Switched to ${PANEL}: it shows the panel's key and generation 3, higher than 2.`);
    expect(await saved()).toMatchObject({ panelUrl: PANEL, otherUrls: [SECOND], highestGeneration: 3 });
    await expect(version(nodeId)).resolves.toBeTruthy();
  });

  it("goes back to its old address when that one later shows a higher generation", async () => {
    const nodeId = await enrolled();
    start();
    await until(() => connectedTo(PANEL));
    await announce(nodeId, SECOND);

    down.add(PANEL).add(SECOND);
    await setGeneration(2);
    down.delete(SECOND);
    await until(async () => (await saved())?.panelUrl === SECOND);
    await expect(version(nodeId)).resolves.toBeTruthy();

    // The move is undone: the panel on the old machine is started again
    // (resumed, with a generation higher still), the new one is gone.
    down.add(SECOND);
    await setGeneration(3);
    down.delete(PANEL);

    await until(async () => (await saved())?.panelUrl === PANEL);
    expect(logs).toContain(`Switched to ${PANEL}: it shows the panel's key and generation 3, higher than 2.`);
    expect(await saved()).toMatchObject({ panelUrl: PANEL, otherUrls: [SECOND], highestGeneration: 3 });
    await expect(version(nodeId)).resolves.toBeTruthy();
  });
});

describe("generations in unix seconds (two restores of one bundle)", () => {
  // A restore sets the generation to at least the time in unix seconds, so
  // the restore made later always shows the higher one.
  const EARLIER = 1_800_000_000;
  const LATER = 1_900_000_000;

  async function enrolledAt(generation: number) {
    await identity.getPanelIdentity();
    await setGeneration(generation);
    const nodeId = await enrolled();
    expect((await saved())?.highestGeneration).toBe(generation);
    return nodeId;
  }

  it("at the same address: the later restore is taken, and the earlier one refused there afterwards", async () => {
    const nodeId = await enrolledAt(EARLIER);
    start();
    await until(() => connectedTo(PANEL));

    // The second restore answers at the same address (a tunnel), with a higher generation.
    down.add(PANEL);
    await setGeneration(LATER);
    down.delete(PANEL);
    await until(async () => (await saved())?.highestGeneration === LATER);
    await expect(version(nodeId)).resolves.toBeTruthy();

    // The first restore answers there again: it is not served.
    standIns.set(PANEL, standIn(EARLIER));
    const refused = await until(() =>
      logs.find((l) => l.includes(`generation ${EARLIER} is lower than ${LATER}`)),
    );
    expect(refused).toMatch(/It is not served/);
    expect(await saved()).toMatchObject({ panelUrl: PANEL, highestGeneration: LATER });

    // The later one comes back, and the runner with it.
    standIns.delete(PANEL);
    await expect(version(nodeId)).resolves.toBeTruthy();
    expect((await saved())?.highestGeneration).toBe(LATER);
  });

  it("at another address: switched to the later restore, and the earlier one refused afterwards", async () => {
    const nodeId = await enrolledAt(EARLIER);
    start();
    await until(() => connectedTo(PANEL));
    await announce(nodeId, SECOND, EARLIER);
    expect(await saved()).toMatchObject({ otherUrls: [SECOND], lastAnnouncement: { generation: EARLIER } });

    down.add(PANEL).add(SECOND);
    await setGeneration(LATER);
    down.delete(SECOND);
    await until(async () => (await saved())?.panelUrl === SECOND);
    expect(logs).toContain(`Switched to ${SECOND}: it shows the panel's key and generation ${LATER}, higher than ${EARLIER}.`);
    expect(await saved()).toMatchObject({ panelUrl: SECOND, otherUrls: [PANEL], highestGeneration: LATER });
    await expect(version(nodeId)).resolves.toBeTruthy();

    // The later one is gone; the earlier one answers at the old address.
    down.add(SECOND);
    standIns.set(PANEL, standIn(EARLIER));
    down.delete(PANEL);
    const from = asked.length;
    const refused = await until(() => logs.find((l) => l.startsWith(`Did not switch to ${PANEL}`)));
    expect(refused).toMatch(new RegExp(`generation ${EARLIER} is not higher than ${LATER}`));
    expect(asked.slice(from).filter((a) => a.origin === PANEL && a.path === "/api/runner/session")).toEqual([]);
    expect(await saved()).toMatchObject({ panelUrl: SECOND, otherUrls: [PANEL], highestGeneration: LATER });
  });
});

describe("an address the node was pointed to (point.json)", () => {
  it("is tried first, and taken when its generation is not lower", async () => {
    const nodeId = await enrolled();
    await point(JSON.stringify({ url: SECOND }));
    asked = [];
    start();

    await until(async () => (await saved())?.panelUrl === SECOND);
    expect(asked.filter((a) => a.origin === PANEL)).toEqual([]);
    expect(await saved()).toMatchObject({ panelUrl: SECOND, otherUrls: [PANEL], highestGeneration: 1 });
    expect(logs).toContain(
      `Switched to ${SECOND}, where this node was pointed: it shows the panel's key and generation 1, not lower than 1.`,
    );
    // The runner stores the new address first and removes point.json after it.
    await until(async () => !(await hasPoint()));
    await expect(version(nodeId)).resolves.toBeTruthy();
  });

  it.each([
    ["cannot be reached", () => void down.add(SECOND)],
    ["shows a lower generation", () => void standIns.set(SECOND, standIn(1))],
    ["is not signed with the pinned key", () => void standIns.set(SECOND, standIn(9, generateKeyPair().privateKeyPem))],
  ])("is kept when it %s, and the runner connects where it was", async (_what, arrange) => {
    const nodeId = await enrolled();
    const state = (await saved())!;
    await runnerState.saveState(stateDir, { ...state, highestGeneration: 2 });
    await setGeneration(2);
    arrange();
    await point(JSON.stringify({ url: SECOND }));
    start();

    await until(() => connectedTo(PANEL));
    expect(logs.some((l) => l.startsWith(`Could not use ${SECOND}, where this node was pointed`))).toBe(true);
    expect(await hasPoint()).toBe(true);
    expect(await saved()).toMatchObject({ panelUrl: PANEL, highestGeneration: 2 });
    expect((await saved())?.otherUrls).toBeUndefined();
    await expect(version(nodeId)).resolves.toBeTruthy();
  });

  it.each([
    ["an address in plain http", JSON.stringify({ url: "http://evil.test" })],
    ["an internal address on another port", JSON.stringify({ url: "http://aethera-app:3001" })],
    ["no JSON", "https://new.panel.test"],
    ["no address", JSON.stringify({ address: SECOND })],
  ])("is removed when it holds %s", async (_what, body) => {
    const nodeId = await enrolled();
    await point(body);
    start();

    await until(() => connectedTo(PANEL));
    expect(logs.some((l) => /point\.json/.test(l) && /removed/i.test(l))).toBe(true);
    expect(await hasPoint()).toBe(false);
    expect(asked.filter((a) => a.origin !== PANEL)).toEqual([]);
    await expect(version(nodeId)).resolves.toBeTruthy();
  });

  it("may be the panel's address in its own Docker network, which the runner then keeps", async () => {
    const nodeId = await enrolled();
    await point(JSON.stringify({ url: INTERNAL }));
    start();

    await until(async () => (await saved())?.panelUrl === INTERNAL);
    expect(await saved()).toMatchObject({ panelUrl: INTERNAL, otherUrls: [PANEL] });
    await expect(version(nodeId)).resolves.toBeTruthy();

    // Started again: from its state, at the internal address.
    await stopRunners();
    stop = new AbortController();
    logs = [];
    asked = [];
    start();
    await until(() => connectedTo(INTERNAL));
    await expect(version(nodeId)).resolves.toBeTruthy();
    expect(asked.filter((a) => a.origin !== INTERNAL)).toEqual([]);
  });
});
