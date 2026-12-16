import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { generateKeyPair } from "@/host/protocol/keys";
import { b64url, sha256 } from "@/host/protocol/codec";
import { signBytes } from "@/host/protocol/keys";
import { signAnnouncement, signOrder, statement } from "@/host/protocol/messages";
import type { Host } from "@/host/types";
import { nodeMaker } from "./maker";

// The runner program against the panel's real gateway, in one process: the
// runner's fetch is handed to the route handlers. Enrollment, sessions, the
// order stream and its fallback, revoking, a panel restart, the generation.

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
let orders: typeof import("@/host/runner/orders");

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handlers = new Map<string, Handler>();

const PANEL = "https://panel.test";
const admin = new mongoose.Types.ObjectId().toString();
const CAPACITY = { memory: { total: 8e9, free: 3e9 }, cores: 2, disk: { data: { total: 1e11, free: 4e10 }, backup: null } };
const host = { system: { capacity: async () => CAPACITY } } as unknown as Host;

/** What a buffering proxy does to an event stream: the headers come, the lines do not. */
let bufferStream = false;

/** What stands between the runner and the panel in a test: it may answer itself, or pass on. */
type Between = (url: URL, init: RequestInit | undefined, pass: () => Promise<Response>) => Promise<Response>;
let between: Between | null = null;

const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== PANEL) throw new TypeError(`fetch failed: ${url.origin}`);
  const handler = handlers.get(url.pathname);
  if (!handler) return new Response("not found", { status: 404 });
  const pass = () => handler(new NextRequest(url, init as never), { params: Promise.resolve({}) });
  const res = between ? await between(url, init, pass) : await pass();
  if (bufferStream && url.pathname === "/api/runner/channel" && res.ok) {
    void res.body?.cancel();
    return new Response(new ReadableStream({ start() {} }), { headers: res.headers });
  }
  return res;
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
  identity = await import("@/lib/nodes/identity");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  PanelIdentityModel = (await import("@/lib/db/models/panel-identity")).PanelIdentityModel;
  runner = await import("@/host/runner/runner");
  enrollment = await import("@/host/runner/enroll");
  runnerState = await import("@/host/runner/state");
  orders = await import("@/host/runner/orders");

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
let logs: string[];
/** The runners a test started: each resolves once it stopped and left nothing behind. */
let running: Promise<void>[] = [];

beforeEach(async () => {
  await NodeModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
  bufferStream = false;
  between = null;
  stateDir = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-"));
  stop = new AbortController();
  logs = [];
  running = [];
});

/**
 * Stops the runners and waits until they are done: a runner returns once
 * nothing it began writes to its state folder any more, so the folder is
 * removed after, not while a write is under way (a wait of a few ms raced it).
 */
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
  await stopRunners();
  presence.forgetAll();
  outbox.dropAll();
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
};

async function enrolled(name = "node-a") {
  const { token, nodeId } = await nodes.addNode(name, await nodeMaker(admin));
  await enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch });
  return nodeId;
}

function start(timing: Partial<typeof TIMING & { renewMs: number }> = {}) {
  const run = runner.runRunner({
    stateDir,
    host,
    fetch: routedFetch,
    signal: stop.signal,
    timing: { ...TIMING, ...timing },
    log: (line) => logs.push(line),
  });
  running.push(run);
  // A runner that throws ends the test that started it with its error, at the end.
  run.catch(() => {});
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function until<T>(check: () => Promise<T | undefined | false> | T | undefined | false, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out. Runner said:\n${logs.join("\n")}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("enrolling", () => {
  it("pins the panel's key and keeps its own key to itself", async () => {
    const nodeId = await enrolled();
    const state = await runnerState.loadState(stateDir);
    const panel = await identity.getPanelIdentity();
    expect(state).toMatchObject({ nodeId, nodeName: "node-a", panelUrl: PANEL, panelPublicKey: panel.publicKey, highestGeneration: 1 });

    const stored = await readFile(path.join(stateDir, "state.json"), "utf-8");
    expect(stored).not.toContain("PRIVATE KEY");
    if (process.platform !== "win32") {
      expect((await stat(path.join(stateDir, "runner-key.pem"))).mode & 0o777).toBe(0o600);
    }
    const node = await NodeModel.findById(nodeId).lean();
    expect(node?.publicKey).toBe(runnerState.publicKeyOfState(await runnerState.loadKey(stateDir)));
  });

  it("names the machine it runs on, and leaves out a name the panel would not take", async () => {
    const a = await nodes.addNode("node-a", await nodeMaker(admin));
    await enrollment.enroll({ panelUrl: PANEL, token: a.token, stateDir, fetch: routedFetch, hostname: "vm-1.example" });
    expect((await NodeModel.findById(a.nodeId).lean())?.hostname).toBe("vm-1.example");

    const b = await nodes.addNode("node-b", await nodeMaker(admin));
    const other = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-"));
    try {
      await enrollment.enroll({ panelUrl: PANEL, token: b.token, stateDir: other, fetch: routedFetch, hostname: "my_host" });
      const node = await NodeModel.findById(b.nodeId).lean();
      expect(node?.state).toBe("active");
      expect(node?.hostname).toBeUndefined();
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("keeps nothing of an answer that is not signed with the key it names, as one changed on its way", async () => {
    const { token } = await nodes.addNode("node-a", await nodeMaker(admin));
    let given: Record<string, unknown> | undefined;
    const changedBy = (change: Record<string, unknown>) =>
      enrollment.enroll({
        panelUrl: PANEL,
        token,
        stateDir,
        fetch: async (input, init) => {
          // The token is used once: each try gets the panel's one answer, changed.
          given ??= (await (await routedFetch(input, init)).json()) as Record<string, unknown>;
          return Response.json({ ...given, ...change });
        },
      });
    for (const change of [{ panelPublicKey: generateKeyPair().publicKey }, { generation: 7 }, { nodeId: "65f0000000000000000000a1" }]) {
      await expect(changedBy(change), Object.keys(change)[0]).rejects.toThrow(/not signed with its key/);
    }
    expect(await runnerState.loadState(stateDir)).toBeNull();
  });

  it("refuses to enroll twice, and to enroll with a panel that is not https", async () => {
    await enrolled();
    const { token } = await nodes.addNode("node-b", await nodeMaker(admin));
    await expect(enrollment.enroll({ panelUrl: PANEL, token, stateDir, fetch: routedFetch })).rejects.toThrow(
      /enrolled already/i,
    );
    const other = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-"));
    await expect(
      enrollment.enroll({ panelUrl: "http://panel.test", token, stateDir: other, fetch: routedFetch }),
    ).rejects.toThrow(/https/i);
    await rm(other, { recursive: true, force: true });
  });
});

describe("running", () => {
  it("connects, answers the panel's orders, and the node shows its capacity", async () => {
    const nodeId = await enrolled();
    start();
    const capacity = await until(async () => (await NodeModel.findById(nodeId).lean())?.capacity);
    expect(capacity).toEqual(CAPACITY);
    await expect(outbox.sendOrder(nodeId, "node.version", {})).resolves.toMatchObject({
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
    });
    expect(presence.isOnline(nodeId)).toBe(true);
  });

  it("falls back to long polling when the stream's lines do not come through", async () => {
    bufferStream = true;
    const nodeId = await enrolled();
    start();
    await until(() => logs.some((l) => /long polling/i.test(l)));
    await expect(outbox.sendOrder(nodeId, "node.capacity", {})).resolves.toEqual(CAPACITY);
  });

  it("reconnects on its own after the panel restarted", async () => {
    const nodeId = await enrolled();
    start();
    await until(async () => (await NodeModel.findById(nodeId).lean())?.capacity);

    // A restart loses every session and connection the panel held.
    sessions.resetSessions();
    outbox.dropAll();
    presence.forgetAll();

    await expect(outbox.sendOrder(nodeId, "node.version", {}, 8_000)).resolves.toBeTruthy();
  });

  it("is cut off when the node is revoked, and stays out", async () => {
    const nodeId = await enrolled();
    start();
    await until(async () => (await NodeModel.findById(nodeId).lean())?.capacity);

    await nodes.revokeNode(nodeId, admin);
    await until(() => logs.some((l) => /revoked this node/i.test(l)));
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 600)).rejects.toThrow(/not active/);
  });

  describe("a revoked runner (#71)", () => {
    const asks = () => challenges;
    let challenges = 0;
    beforeEach(() => {
      challenges = 0;
    });
    const count = (extra?: (pass: () => Promise<Response>) => Promise<Response> | undefined): Between =>
      async (url, _init, pass) => {
        if (url.pathname === "/api/runner/session/challenge") {
          challenges++;
          const own = extra?.(pass);
          if (own) return own;
        }
        return pass();
      };

    it("says so in its log and stops asking until it is enrolled again", async () => {
      const nodeId = await enrolled();
      between = count();
      await nodes.revokeNode(nodeId, admin);
      start({ refusedWaitMs: 30 });
      await until(() => logs.some((l) => /revoked this node[\s\S]*enroll it anew/i.test(l)));
      const seen = asks();
      await new Promise((r) => setTimeout(r, 400));
      expect(asks()).toBe(seen);
      expect(logs.filter((l) => /Trying again/.test(l))).toHaveLength(0);
    });

    it("waits for its end with a timer that keeps the process: one that ends is started again, and asks again", async () => {
      const set = vi.spyOn(globalThis, "setTimeout");
      try {
        const nodeId = await enrolled();
        await nodes.revokeNode(nodeId, admin);
        start({ refusedWaitMs: 30 });
        await until(() => logs.some((l) => /revoked this node/i.test(l)));
        const HOUR = 3_600_000;
        const held = set.mock.calls.flatMap(([, ms], i) => (Number(ms) >= HOUR ? [set.mock.results[i].value as NodeJS.Timeout] : []));
        expect(held.filter((timer) => timer.hasRef())).toHaveLength(1);
      } finally {
        set.mockRestore();
      }
    });

    // An answer as a panel with the key pinned would give, for the nonce of the request.
    const saying = (
      generation: unknown,
      options: { signedFor?: number; tamper?: boolean; omitGeneration?: boolean } = {},
    ): Between =>
      async (url, init, pass) => {
        if (url.pathname !== "/api/runner/session/challenge") return pass();
        challenges++;
        const { nodeId, nonce } = JSON.parse(String(init?.body)) as { nodeId: string; nonce: string };
        const { privateKey } = await identity.getPanelIdentity();
        let sig = signBytes(privateKey, statement("revoked", nodeId, nonce, options.signedFor ?? (generation as number)));
        if (options.tamper) sig = sig.replace(/.$/, sig.endsWith("A") ? "B" : "A");
        return json({ error: "Refused", ...(options.omitGeneration ? {} : { generation }), revoked: sig }, 403);
      };

    it("stops on a generation equal to the highest it has seen (the panel's own word), and on a higher one", async () => {
      await enrolled();
      between = saying(7);
      start({ refusedWaitMs: 30 });
      await until(() => logs.some((l) => /revoked this node/i.test(l)));
    });

    it("is not stopped by the word of a panel of a lower generation, and keeps asking", async () => {
      const nodeId = await enrolled();
      await nodes.revokeNode(nodeId, admin);
      // The panel here is at generation 1; this runner has seen 5 (a panel restored from an older copy).
      const state = (await runnerState.loadState(stateDir))!;
      await runnerState.saveState(stateDir, { ...state, highestGeneration: 5 });
      between = count();
      start({ refusedWaitMs: 30 });
      await until(() => asks() >= 3);
      expect(logs.some((l) => /revoked this node/i.test(l))).toBe(false);
      expect(logs.some((l) => /lower than 5/.test(l))).toBe(true);
    });

    it.each([
      ["a generation that is missing", { generation: undefined, options: { signedFor: 1, omitGeneration: true } }],
      ["a generation that is not an integer", { generation: "1", options: { signedFor: 1 } }],
      ["a fractional generation", { generation: 1.5, options: {} }],
      ["a generation other than the one signed", { generation: 2, options: { signedFor: 1 } }],
      ["a signature that was changed", { generation: 1, options: { tamper: true } }],
    ] as [string, { generation: unknown; options: Parameters<typeof saying>[1] }][])("is not stopped by %s", async (_what, c) => {
      await enrolled();
      between = saying(c.generation, c.options);
      start({ refusedWaitMs: 30 });
      await until(() => asks() >= 3);
      expect(logs.some((l) => /revoked this node/i.test(l))).toBe(false);
    });

    it("does not stop for the word of another address of the panel, which it only tries as a way to the panel", async () => {
      await enrolled();
      const state = (await runnerState.loadState(stateDir))!;
      // Its own address fails; the other one says "revoked" with a generation that is not higher.
      await runnerState.saveState(stateDir, { ...state, otherUrls: ["https://other.test"] });
      between = async (url, init, pass) => {
        if (url.origin === "https://other.test") return saying(1)(url, init, pass);
        if (url.pathname === "/api/runner/session/challenge") {
          challenges++;
          return json({ error: "Bad gateway" }, 502);
        }
        return pass();
      };
      start({ refusedWaitMs: 30, switchAfterFailures: 2 } as never);
      await until(() => logs.some((l) => /Did not switch to https:\/\/other\.test/.test(l)));
      expect(logs.some((l) => /revoked this node/i.test(l))).toBe(false);
    });

    it.each([
      ["a plain 403 JSON from a proxy", () => json({ error: "Forbidden" }, 403)],
      ["a 403 that names a revocation it did not sign", () => json({ error: "Refused", revoked: "AAAA" }, 403)],
      ["a 403 web page", () => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } })],
      ["a 5xx", () => json({ error: "Internal error" }, 500)],
      ["a bad gateway page", () => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } })],
      ["a network error", () => Promise.reject(new TypeError("fetch failed"))],
    ] as [string, () => Promise<Response> | Response][])("never reads %s as revoked: it asks again", async (_what, answer) => {
      await enrolled();
      between = count(() => Promise.resolve(answer()));
      start({ refusedWaitMs: 30 });
      await until(() => asks() >= 3);
      expect(logs.some((l) => /revoked this node/i.test(l))).toBe(false);
    });
  });

  it("refuses a panel whose generation is lower than one it has seen", async () => {
    const nodeId = await enrolled();
    const state = (await runnerState.loadState(stateDir))!;
    await runnerState.saveState(stateDir, { ...state, highestGeneration: 5 });
    start();
    await until(() => logs.some((l) => /generation 1 is lower than 5/i.test(l)));
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 600)).rejects.toThrow(/in time/);
    expect((await runnerState.loadState(stateDir))?.highestGeneration).toBe(5);
  });

  it("says a panel older than itself must be updated first, and does not keep knocking (design 6.13)", async () => {
    await enrolled();
    // A panel of before the protocol number refuses the field it does not know.
    let opened = 0;
    between = async (url, init, pass) => {
      if (url.pathname !== "/api/runner/session") return pass();
      opened++;
      return json({ error: 'Unexpected field "protocol"' }, 400);
    };
    start({ refusedWaitMs: 60_000 });
    await until(() => logs.some((l) => /older than this runner.*Update the panel first\. Trying again in 60 s\./.test(l)));
    expect(opened).toBe(1);
  });

  it("takes a higher generation and keeps it", async () => {
    const nodeId = await enrolled();
    await PanelIdentityModel.updateOne({}, { generation: 3 });
    identity.forgetPanelIdentity();
    start();
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 8_000)).resolves.toBeTruthy();
    expect((await runnerState.loadState(stateDir))?.highestGeneration).toBe(3);
    await PanelIdentityModel.updateOne({}, { generation: 1 });
    identity.forgetPanelIdentity();
  });
});

describe("a way to the panel that keeps failing", () => {
  /**
   * The pauses the runner says it takes between attempts at the order
   * stream, and the time between the attempts as the panel sees them. An
   * attempt waits at least its pause, so a measured gap is only ever longer,
   * never too short by chance (a count of attempts in a fixed time was).
   */
  const pauses = async (answer: () => Response) => {
    const at: number[] = [];
    between = async (url, _init, pass) => {
      if (url.pathname !== "/api/runner/channel") return pass();
      at.push(performance.now());
      return answer();
    };
    await enrolled();
    start({ backoffMaxMs: 400 });
    await until(() => at.length >= 5);
    const said = logs
      .map((l) => /(?:Trying again|Opening it again) in ([\d.]+) s\./.exec(l)?.[1])
      .filter((x): x is string => x !== undefined)
      .map((x) => Number(x) * 1000);
    return { said, gaps: at.slice(1).map((t, i) => t - at[i]) };
  };

  const waitsLonger = ({ said, gaps }: { said: number[]; gaps: number[] }) => {
    // 50 ms at first, then twice as long up to 400 ms, each ±25 %; said to a tenth of a second.
    expect(said.length).toBeGreaterThanOrEqual(4);
    expect(said[0]).toBeLessThanOrEqual(100);
    expect(said[3]).toBeGreaterThanOrEqual(300);
    // It never tries again at once, and waits longer as it goes on.
    for (const gap of gaps.slice(0, 4)) expect(gap).toBeGreaterThanOrEqual(30);
    expect(gaps[3]).toBeGreaterThanOrEqual(290);
  };

  it("waits, and longer each time, when the order stream ends at once", async () => {
    waitsLonger(
      await pauses(
        () => new Response(": connected\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
      ),
    );
  });

  it("waits, and longer each time, when the order stream is refused", async () => {
    waitsLonger(await pauses(() => json({ error: "Bad gateway" }, 502)));
  });
});

describe("a runner whose clock is not the panel's", () => {
  it.each([
    ["10 minutes ahead", -10 * 60_000],
    ["10 minutes behind", 10 * 60_000],
  ])("connects and stays when its clock runs %s", async (_what, panelAhead) => {
    // The panel's times as a runner sees them when the clocks differ:
    // every point in time the panel names is off by the difference.
    let sessions = 0;
    between = async (url, _init, pass) => {
      const res = await pass();
      if (url.pathname !== "/api/runner/session" || !res.ok) return res;
      sessions++;
      const body = (await res.json()) as Record<string, number>;
      for (const key of Object.keys(body)) if (/At$/.test(key) && typeof body[key] === "number") body[key] += panelAhead;
      return json(body, 200);
    };
    const nodeId = await enrolled();
    start({ renewMs: 150 });
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 5_000)).resolves.toBeTruthy();
    // One renewal with the clocks apart, then an order at once. Not later:
    // the stream stays sealed for its first session (it ends when that one
    // does, after minutes), and a runner that renews every 150 ms has let
    // that one go after four renewals, where one every two minutes keeps it.
    const renewed = sessions + 1;
    await until(() => sessions >= renewed);
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 5_000)).resolves.toBeTruthy();
    expect(logs.filter((l) => /ran out|lost/i.test(l))).toEqual([]);
  });
});

describe("a challenge for this runner", () => {
  it("opens no session with a challenge the panel gave for another request", async () => {
    await enrolled();
    let sessionsAsked = 0;
    between = async (url, init, pass) => {
      if (url.pathname === "/api/runner/session") sessionsAsked++;
      if (url.pathname !== "/api/runner/session/challenge") return pass();
      // Someone else's request for this node, its challenge handed to this runner.
      const body = { ...JSON.parse(String(init?.body)), nonce: b64url(sha256("someone else's nonce")) };
      const other = new NextRequest(url, { method: "POST", body: JSON.stringify(body) });
      return handlers.get(url.pathname)!(other, { params: Promise.resolve({}) });
    };
    start();
    await until(() => logs.some((l) => /challenge is not signed for this runner/i.test(l)));
    expect(sessionsAsked).toBe(0);
  });
});

describe("renewing the session", () => {
  it("renews with the session it holds, and keeps it while renewals fail", async () => {
    const nodeId = await enrolled();
    let failing = true;
    let opened = 0;
    let renewals = 0;
    between = async (url, init, pass) => {
      if (url.pathname === "/api/runner/session/challenge") {
        if (new Headers(init?.headers).get("authorization")) {
          renewals++;
          if (failing) return json({ error: "Busy" }, 503);
        } else {
          opened++;
        }
      }
      return pass();
    };
    start({ renewMs: 100 });

    await until(() => renewals >= 4);
    expect(opened).toBe(1);
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 3_000)).resolves.toBeTruthy();

    failing = false;
    const before = renewals;
    await until(() => renewals >= before + 2);
    expect(opened).toBe(1);
    await expect(outbox.sendOrder(nodeId, "node.version", {}, 3_000)).resolves.toBeTruthy();
  });
});

describe("a renewal that comes back late", () => {
  it("is let go when its connection was lost meanwhile", async () => {
    await enrolled();
    let release: (() => void) | null = null;
    let late: string | null = null;
    let cut = false;
    const usedAfter = new Set<string>();
    let callsAfter = 0;
    between = async (url, init, pass) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (late && auth) {
        usedAfter.add(auth.replace(/^Bearer /, ""));
        callsAfter++;
      }
      if (url.pathname === "/api/runner/session" && auth && !release) {
        await new Promise<void>((r) => (release = r));
        const res = await pass();
        late = ((await res.clone().json()) as { token: string }).token;
        return res;
      }
      if (url.pathname === "/api/runner/heartbeat" && release && !cut) {
        cut = true;
        return json({ error: "Bad gateway" }, 502);
      }
      return pass();
    };
    start({ renewMs: 100 });
    await until(() => logs.filter((l) => /^Connected to/.test(l)).length >= 2);
    release!();
    await until(() => late !== null);
    // Enough calls after it came back that the late session would be among them.
    await until(() => callsAfter >= 5);
    expect(usedAfter.has(late!)).toBe(false);
  });
});

describe("an order as the runner sees it", () => {
  const panel = generateKeyPair();
  const NODE = "65f0000000000000000000a1";
  let calls = 0;
  const counting = {
    system: {
      capacity: async () => {
        calls++;
        return CAPACITY;
      },
    },
  } as unknown as Host;
  const SESSION = b64url(sha256("the session the runner holds"));
  /** The runner as it starts: its state from disk. */
  const started = async () =>
    new orders.OrderHandler({
      nodeId: NODE,
      panelPublicKey: panel.publicKey,
      store: new runnerState.StateStore(stateDir, (await runnerState.loadState(stateDir))!),
      ownSession: (id) => id === SESSION,
      host: counting,
    });
  const make = async () => {
    await runnerState.saveState(stateDir, {
      nodeId: NODE,
      nodeName: "n",
      panelUrl: PANEL,
      panelPublicKey: panel.publicKey,
      panelId: "x",
      highestGeneration: 2,
      enrolledAt: new Date().toISOString(),
    });
    return started();
  };
  const order = (over: Record<string, unknown> = {}) => ({
    id: 10,
    type: "node.capacity",
    args: {},
    nodeId: NODE,
    generation: 2,
    issuedAt: Date.now(),
    session: SESSION,
    ...over,
  });

  it("is carried out once, however often it comes", async () => {
    calls = 0;
    const handler = await make();
    const envelope = signOrder(panel.privateKeyPem, order());
    const first = await handler.handle(envelope);
    const again = await handler.handle(envelope);
    expect(first).toEqual({ orderId: 10, ok: true, result: CAPACITY });
    expect(again).toEqual(first);
    expect(calls).toBe(1);
  });

  it.each([
    ["signed by another key", () => signOrder(generateKeyPair().privateKeyPem, order())],
    ["for another node", () => signOrder(panel.privateKeyPem, order({ nodeId: "65f0000000000000000000b2" }))],
    ["of a lower generation", () => signOrder(panel.privateKeyPem, order({ generation: 1 }))],
    ["for another session", () => signOrder(panel.privateKeyPem, order({ session: b64url(sha256("another session")) }))],
    ["for no session", () => signOrder(panel.privateKeyPem, order({ session: undefined }))],
  ])("is not carried out when %s", async (_what, envelope) => {
    calls = 0;
    expect(await (await make()).handle(envelope())).toBeNull();
    expect(calls).toBe(0);
  });

  it("is answered with a refusal when it is not on the list", async () => {
    const answer = await (await make()).handle(
      signOrder(panel.privateKeyPem, order({ type: "docker.exec", args: { cmd: "id" } })),
    );
    expect(answer).toMatchObject({ orderId: 10, ok: false, error: { code: "UNKNOWN_ORDER" } });
  });

  it("is not carried out at or below the highest id taken, also after a restart", async () => {
    calls = 0;
    expect(await (await make()).handle(signOrder(panel.privateKeyPem, order({ id: 10 })))).toMatchObject({ ok: true });
    expect((await runnerState.loadState(stateDir))?.lastOrder).toEqual({ generation: 2, id: 10 });

    const restarted = await started();
    for (const id of [10, 9]) {
      expect(await restarted.handle(signOrder(panel.privateKeyPem, order({ id })))).toMatchObject({
        orderId: id,
        ok: false,
        error: { code: "ALREADY_TAKEN" },
      });
    }
    expect(calls).toBe(1);
    expect(await restarted.handle(signOrder(panel.privateKeyPem, order({ id: 11 })))).toMatchObject({ ok: true });
    expect(calls).toBe(2);
  });

  it("counts ids anew for a higher generation of the panel", async () => {
    calls = 0;
    const handler = await make();
    await handler.handle(signOrder(panel.privateKeyPem, order({ id: 10 })));
    expect(await handler.handle(signOrder(panel.privateKeyPem, order({ id: 3, generation: 3 })))).toMatchObject({ ok: true });
    expect(calls).toBe(2);
    expect((await runnerState.loadState(stateDir))?.lastOrder).toEqual({ generation: 3, id: 3 });
  });
});

describe("a new panel address", () => {
  it("is taken only when the pinned key signed it", async () => {
    const panel = generateKeyPair();
    const state = {
      nodeId: "65f0000000000000000000a1",
      nodeName: "n",
      panelUrl: PANEL,
      panelPublicKey: panel.publicKey,
      panelId: "x",
      highestGeneration: 2,
      enrolledAt: new Date().toISOString(),
    };
    const signed = signAnnouncement(panel.privateKeyPem, { url: "https://new.panel.test", generation: 2, issuedAt: 1 });
    expect(runner.followAddress(state, signed).panelUrl).toBe("https://new.panel.test");

    const forged = signAnnouncement(generateKeyPair().privateKeyPem, { url: "https://evil.test", generation: 9, issuedAt: 1 });
    expect(() => runner.followAddress(state, forged)).toThrow(/signature/i);

    const older = signAnnouncement(panel.privateKeyPem, { url: "https://old.panel.test", generation: 1, issuedAt: 1 });
    expect(() => runner.followAddress(state, older)).toThrow(/generation/i);
  });

  it("is taken only when it is newer than the last one, which is kept", async () => {
    const panel = generateKeyPair();
    const at = (generation: number, issuedAt: number) =>
      signAnnouncement(panel.privateKeyPem, { url: `https://g${generation}-${issuedAt}.panel.test`, generation, issuedAt });
    const state = {
      nodeId: "65f0000000000000000000a1",
      nodeName: "n",
      panelUrl: PANEL,
      panelPublicKey: panel.publicKey,
      panelId: "x",
      highestGeneration: 2,
      enrolledAt: new Date().toISOString(),
      lastAnnouncement: { generation: 2, issuedAt: 100 },
    };
    expect(() => runner.followAddress(state, at(2, 100))).toThrow(/not newer/i);
    expect(() => runner.followAddress(state, at(2, 99))).toThrow(/not newer/i);
    expect(runner.followAddress(state, at(3, 5))).toMatchObject({
      panelUrl: "https://g3-5.panel.test",
      highestGeneration: 3,
      lastAnnouncement: { generation: 3, issuedAt: 5 },
    });

    const next = runner.followAddress(state, at(2, 101));
    expect(next.lastAnnouncement).toEqual({ generation: 2, issuedAt: 101 });
    await runnerState.saveState(stateDir, next);
    const loaded = (await runnerState.loadState(stateDir))!;
    expect(() => runner.followAddress(loaded, at(2, 101))).toThrow(/not newer/i);
  });

  it("is not taken when the panel announced it before the runner enrolled", async () => {
    const before = Date.now() - 1;
    await enrolled();
    const state = (await runnerState.loadState(stateDir))!;
    expect(state.lastAnnouncement?.generation).toBe(1);
    const panel = await identity.getPanelIdentity();
    const old = signAnnouncement(panel.privateKey, { url: "https://old.panel.test", generation: 1, issuedAt: before });
    expect(() => runner.followAddress(state, old)).toThrow(/not newer/i);
  });
});
