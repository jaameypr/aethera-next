import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { generateKeyPair, signBytes, verifyBytes, type KeyPair } from "@/host/protocol/keys";
import { b64url, sha256, sha256Hex } from "@/host/protocol/codec";
import { openOrder, statement, PIECE_HASH_HEADER, PROTOCOL } from "@/host/protocol/messages";
import { nodeMaker } from "./maker";

// Every route a runner calls authenticates the runner itself and refuses
// when in doubt. Everything a runner sends is untrusted input.

// The panel asks a connected node for its version and capacity on its own;
// here only the orders a test gives are wanted.
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  connected: vi.fn(),
}));

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let bulk: typeof import("@/lib/nodes/bulk");
let limits: typeof import("@/lib/nodes/limits");
let sessions: typeof import("@/lib/nodes/sessions");
let identity: typeof import("@/lib/nodes/identity");
let presence: typeof import("@/lib/nodes/presence");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const routes = {} as Record<
  "enroll" | "challenge" | "session" | "channel" | "orders" | "heartbeat" | "answer" | "events" | "stream",
  Handler
> & { bulkPut: Handler; bulkGet: Handler };

const admin = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();

  nodes = await import("@/lib/nodes/node.service");
  outbox = await import("@/lib/nodes/outbox");
  bulk = await import("@/lib/nodes/bulk");
  limits = await import("@/lib/nodes/limits");
  sessions = await import("@/lib/nodes/sessions");
  identity = await import("@/lib/nodes/identity");
  presence = await import("@/lib/nodes/presence");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  await NodeModel.syncIndexes();
  await InstallTokenModel.syncIndexes();

  routes.enroll = (await import("@/app/api/runner/enroll/route")).POST as Handler;
  routes.challenge = (await import("@/app/api/runner/session/challenge/route")).POST as Handler;
  routes.session = (await import("@/app/api/runner/session/route")).POST as Handler;
  routes.channel = (await import("@/app/api/runner/channel/route")).POST as Handler;
  routes.orders = (await import("@/app/api/runner/orders/route")).POST as Handler;
  routes.heartbeat = (await import("@/app/api/runner/heartbeat/route")).POST as Handler;
  routes.answer = (await import("@/app/api/runner/answer/route")).POST as Handler;
  routes.events = (await import("@/app/api/runner/events/route")).POST as Handler;
  routes.stream = (await import("@/app/api/runner/stream/route")).POST as Handler;
  const bulkRoute = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  routes.bulkPut = bulkRoute.PUT as unknown as Handler;
  routes.bulkGet = bulkRoute.GET as unknown as Handler;
});

afterAll(async () => {
  outbox.dropAll();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await InstallTokenModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  outbox.dropAll();
  presence.forgetAll();
});

/** The runner's nonce for a challenge; one for every test is enough here. */
const NONCE = b64url(sha256("the runner's nonce"));

let ip = 0;
function call(
  handler: Handler,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  init: { method?: string; signal?: AbortSignal; raw?: string | Buffer; params?: Record<string, string> } = {},
): Promise<Response> {
  const req = new NextRequest(`https://panel.example.com${path}`, {
    method: init.method ?? "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.0.0.${(ip++ % 250) + 1}`,
      ...headers,
    },
    body: (init.raw as BodyInit | undefined) ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: init.signal,
  });
  return handler(req, { params: Promise.resolve(init.params ?? {}) });
}

function enrollBody(token: string, key: KeyPair) {
  return {
    token,
    publicKey: key.publicKey,
    proof: signBytes(key.privateKeyPem, statement("enroll", sha256Hex(token), key.publicKey)),
    runnerVersion: "1.0.0",
  };
}

async function enrolled(name = "node-a") {
  const key = generateKeyPair();
  const { token } = await nodes.addNode(name, await nodeMaker(admin.toString()));
  const res = await call(routes.enroll, "/api/runner/enroll", enrollBody(token, key));
  expect(res.status).toBe(200);
  const body = await res.json();
  return { key, nodeId: body.nodeId as string, enrollment: body };
}

/**
 * A session for the node; `headers` to renew with one it holds, or to call
 * from an address of its own. A runner of this version says its protocol
 * (`protocol`: what it says instead, or null for a runner from before).
 */
async function session(
  nodeId: string,
  key: KeyPair,
  headers: Record<string, string> = {},
  protocol: number | null = PROTOCOL,
): Promise<string> {
  const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE }, headers);
  expect(c.status).toBe(200);
  const { challenge, generation } = await c.json();
  const signature = signBytes(key.privateKeyPem, statement("session", nodeId, NONCE, challenge, generation));
  const s = await call(
    routes.session,
    "/api/runner/session",
    { nodeId, nonce: NONCE, challenge, signature, runnerVersion: "1.0.1", ...(protocol === null ? {} : { protocol }) },
    headers,
  );
  expect(s.status).toBe(200);
  return (await s.json()).token;
}

function as(token: string, nodeId: string) {
  return { authorization: `Bearer ${token}`, "x-aethera-node": nodeId };
}

describe("enrollment", () => {
  it("binds the runner's key to the node and answers with the panel's key, signed", async () => {
    const { key, nodeId, enrollment } = await enrolled();
    const panel = await identity.getPanelIdentity();

    expect(enrollment.panelPublicKey).toBe(panel.publicKey);
    expect(
      verifyBytes(
        panel.publicKey,
        statement("enrolled", nodeId, key.publicKey, enrollment.generation, enrollment.issuedAt),
        enrollment.signature,
      ),
    ).toBe(true);
    const node = await NodeModel.findById(nodeId).lean();
    expect(node).toMatchObject({ state: "active", publicKey: key.publicKey, runnerVersion: "1.0.0" });
    expect((await ProjectLogModel.findOne({ action: "NODE_ADDED" }).lean())?.details).toMatchObject({
      nodeName: "node-a",
    });
  });

  it("refuses a token that was used, and logs it", async () => {
    const { token } = await nodes.addNode("node-a", await nodeMaker(admin.toString()));
    expect((await call(routes.enroll, "/api/runner/enroll", enrollBody(token, generateKeyPair()))).status).toBe(200);

    const again = await call(routes.enroll, "/api/runner/enroll", enrollBody(token, generateKeyPair()));
    expect(again.status).toBe(403);
    const log = await ProjectLogModel.findOne({ action: "NODE_ENROLL_REFUSED" }).lean();
    expect(log?.details).toMatchObject({ nodeName: "node-a", reason: "used" });
  });

  it("lets only one of two runners racing with the same token in", async () => {
    const { token } = await nodes.addNode("node-a", await nodeMaker(admin.toString()));
    const results = await Promise.all(
      Array.from({ length: 6 }, () => call(routes.enroll, "/api/runner/enroll", enrollBody(token, generateKeyPair()))),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 403)).toHaveLength(5);
  });

  it("refuses an expired token, and logs it", async () => {
    const { token } = await nodes.addNode("node-a", await nodeMaker(admin.toString()));
    await InstallTokenModel.updateOne({}, { expiresAt: new Date(Date.now() - 1000) });
    const res = await call(routes.enroll, "/api/runner/enroll", enrollBody(token, generateKeyPair()));
    expect(res.status).toBe(403);
    const log = await ProjectLogModel.findOne({ action: "NODE_ENROLL_REFUSED" }).lean();
    expect(log?.details).toMatchObject({ reason: "expired" });
    expect(await NodeModel.findOne({ state: "active" })).toBeNull();
  });

  it("refuses a token it does not know, without an audit entry for nobody", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await call(routes.enroll, "/api/runner/enroll", enrollBody(b64url(sha256("x")), generateKeyPair()));
    expect(res.status).toBe(403);
    expect(await ProjectLogModel.countDocuments()).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("refuses a runner that cannot prove it holds the key, and leaves the token unused", async () => {
    const { token } = await nodes.addNode("node-a", await nodeMaker(admin.toString()));
    const key = generateKeyPair();
    const res = await call(routes.enroll, "/api/runner/enroll", {
      ...enrollBody(token, key),
      publicKey: generateKeyPair().publicKey,
    });
    expect(res.status).toBe(403);
    expect((await InstallTokenModel.findOne().lean())?.usedAt).toBeUndefined();
  });

  it("refuses a body of excessive size, and one that is no JSON", async () => {
    const big = await call(routes.enroll, "/api/runner/enroll", undefined, {}, { raw: "x".repeat(200_000) });
    expect(big.status).toBe(413);
    const junk = await call(routes.enroll, "/api/runner/enroll", undefined, {}, { raw: "{not json" });
    expect(junk.status).toBe(400);
  });

  it("slows down a caller that keeps trying", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const res = await call(routes.enroll, "/api/runner/enroll", { token: "x" }, { "x-forwarded-for": "10.9.9.9" });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });
});

describe("a flood of junk on the session routes", () => {
  const junkFrom = async (address: (i: number) => string, count: number) => {
    for (let i = 0; i < count; i++) {
      const headers = { "x-forwarded-for": address(i) };
      const nodeId = new mongoose.Types.ObjectId().toString();
      if (i % 2 === 0) {
        await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE }, headers);
      } else {
        await call(
          routes.session,
          "/api/runner/session",
          { nodeId, nonce: NONCE, challenge: b64url(sha256(`c${i}`)), signature: b64url(new Uint8Array(64)), runnerVersion: "1.0.0" },
          headers,
        );
      }
    }
  };

  it.each([
    ["one address", () => "192.0.2.66"],
    ["many addresses", (i: number) => `198.51.${(i >> 8) & 255}.${i & 255}`],
  ])("from %s keeps no enrolled node from renewing its session or opening one", async (_what, address) => {
    const { key, nodeId } = await enrolled();
    const held = await session(nodeId, key);
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await junkFrom(address, 1_400);
    } finally {
      quiet.mockRestore();
    }

    const renewed = await session(nodeId, key, as(held, nodeId));
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(renewed, nodeId))).status).toBe(200);
    const fresh = await session(nodeId, key, { "x-forwarded-for": "203.0.113.10" });
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(fresh, nodeId))).status).toBe(200);
  }, 60_000);

  it("keeps a node able to open a session while others ask for challenges in its name", async () => {
    const { key, nodeId } = await enrolled();
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 400; i++) {
        const headers = { "x-forwarded-for": `198.51.${(i >> 8) & 255}.${i & 255}` };
        const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE }, headers);
        if (c.status !== 200) continue;
        const { challenge } = await c.json();
        await call(
          routes.session,
          "/api/runner/session",
          { nodeId, nonce: NONCE, challenge, signature: b64url(new Uint8Array(64)), runnerVersion: "1.0.0" },
          headers,
        );
      }
    } finally {
      quiet.mockRestore();
    }
    const token = await session(nodeId, key, { "x-forwarded-for": "203.0.113.20" });
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
  }, 60_000);

  it.each([["cf-connecting-ip"], ["x-forwarded-for"]])(
    "keeps a node able to open a session while failing requests name its address in %s",
    async (header) => {
      const { key, nodeId } = await enrolled();
      const own = { [header]: "203.0.113.30" };
      const statuses: number[] = [];
      const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        for (let i = 0; i < 60; i++) {
          const other = new mongoose.Types.ObjectId().toString();
          const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId: other, nonce: NONCE }, own);
          const s = await call(
            routes.session,
            "/api/runner/session",
            { nodeId, nonce: NONCE, challenge: b64url(new Uint8Array(48)), signature: b64url(new Uint8Array(64)), runnerVersion: "1.0.0" },
            own,
          );
          statuses.push(c.status, s.status);
        }
      } finally {
        quiet.mockRestore();
      }
      // The failures are slowed down; the node is not.
      expect(statuses.slice(0, 10).every((s) => s === 403 || s === 401)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
      const token = await session(nodeId, key, own);
      expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
    },
    60_000,
  );

  it("serves challenges to callers without a session from the lists of active and revoked nodes, not from the database", async () => {
    const { nodeId } = await enrolled();
    const queries: string[] = [];
    mongoose.set("debug", (collection: string, method: string) => {
      queries.push(`${collection}.${method}`);
    });
    try {
      for (let i = 0; i < 20; i++) {
        const headers = { "x-forwarded-for": `198.18.0.${i}` };
        expect((await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE }, headers)).status).toBe(200);
        const other = new mongoose.Types.ObjectId().toString();
        expect((await call(routes.challenge, "/api/runner/session/challenge", { nodeId: other, nonce: NONCE }, headers)).status).toBe(403);
      }
    } finally {
      mongoose.set("debug", false);
    }
    // The two lists, the active nodes' and the revoked ones', once each; nothing per request.
    expect(queries.filter((q) => q.startsWith("nodes."))).toEqual(["nodes.find", "nodes.find"]);
    expect(queries.filter((q) => !q.startsWith("nodes."))).toEqual([]);
  });

  it("opens no session when the list of active nodes is behind the database", async () => {
    const { key, nodeId } = await enrolled();
    const c = await (await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })).json();
    // Changed behind the list's back: the list still says active.
    await NodeModel.updateOne({ _id: nodeId }, { $set: { state: "revoked" } });
    const res = await call(routes.session, "/api/runner/session", {
      nodeId,
      nonce: NONCE,
      challenge: c.challenge,
      signature: signBytes(key.privateKeyPem, statement("session", nodeId, NONCE, c.challenge, c.generation)),
      runnerVersion: "1.0.0",
    });
    expect(res.status).toBe(401);
  });

  it("counts a renewal against the node, not against the address it comes from", async () => {
    const { key, nodeId } = await enrolled();
    let token = await session(nodeId, key, { "x-forwarded-for": "192.0.2.7" });
    for (let i = 0; i < 40; i++) token = await session(nodeId, key, { ...as(token, nodeId), "x-forwarded-for": "192.0.2.7" });
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
  });
});

describe("when a node is online", () => {
  it("not when it enrolled, nor when it opened a session, but when its runner called with the session", async () => {
    const { key, nodeId } = await enrolled();
    expect(await nodes.nodeState(nodeId)).toEqual({ state: "active", online: false });
    expect((await NodeModel.findById(nodeId).lean())?.lastSeenAt).toBeUndefined();

    const token = await session(nodeId, key);
    expect(await nodes.nodeState(nodeId)).toEqual({ state: "active", online: false });
    expect((await nodes.listNodes()).find((n) => n.id === nodeId)?.online).toBe(false);

    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
    expect(await nodes.nodeState(nodeId)).toEqual({ state: "active", online: true });
    expect((await nodes.listNodes()).find((n) => n.id === nodeId)?.online).toBe(true);
  });
});

describe("a runner the panel does not serve (design 6.13)", () => {
  it("records what a runner speaks, and serves one of its own protocol", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
    expect(await NodeModel.findById(nodeId).lean()).toMatchObject({ runnerVersion: "1.0.1", runnerProtocol: PROTOCOL });
    expect(presence.isOnline(nodeId)).toBe(true);
    expect((await nodes.nodeViews([nodeId])).get(nodeId)).not.toHaveProperty("runner");
  });

  it("keeps a runner from before the protocol connected, but gives it no work, and says why", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key, {}, null);
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
    expect(await NodeModel.findById(nodeId).lean()).toMatchObject({ runnerProtocol: 1 });
    expect(presence.isConnected(nodeId)).toBe(true);
    expect(presence.isOnline(nodeId)).toBe(false);
    expect(await nodes.nodeState(nodeId)).toEqual({ state: "active", online: false });

    // Work is refused before it is handed out, with the way out in the message.
    await expect(outbox.sendOrder(nodeId, "containers.list", {}, 1000)).rejects.toMatchObject({
      code: "UNREACHABLE",
      message: expect.stringMatching(/too old.*update it.*or revoke/i),
    });
    const host = (await import("@/lib/nodes/remote-host")).createRemoteHost(nodeId);
    await expect(host.containers.list()).rejects.toThrow(/too old/i);
    // A server's page says what to do, not only "cannot be reached".
    expect((await nodes.nodeViews([nodeId])).get(nodeId)).toMatchObject({ reachable: false, runner: "too-old" });

    // Its version and its update are still asked of it.
    const asked = outbox.sendOrder(nodeId, "node.version", {}, 5000);
    const poll = await call(routes.orders, "/api/runner/orders", { after: 0 }, as(token, nodeId));
    const order = openOrder(((await poll.json()).orders as unknown[])[0], (await identity.getPanelIdentity()).publicKey, nodeId);
    expect(order.type).toBe("node.version");
    await call(routes.answer, "/api/runner/answer", { orderId: order.id, ok: true, result: { version: "1.0.1" } }, as(token, nodeId));
    expect(await asked).toEqual({ version: "1.0.1" });
  });

  it("does not compare a node whose runner it does not serve when it connects", async () => {
    const { key, nodeId } = await enrolled();
    const hook = vi.fn();
    const off = presence.onNodeConnected(hook);
    try {
      vi.mocked(presence.connected).mockImplementation((await vi.importActual<typeof import("@/lib/nodes/presence")>("@/lib/nodes/presence")).connected);
      const token = await session(nodeId, key, {}, PROTOCOL + 1);
      expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(hook).not.toHaveBeenCalled();
      expect(presence.isOnline(nodeId)).toBe(false);
      await expect(outbox.sendOrder(nodeId, "containers.list", {}, 1000)).rejects.toThrow(/newer than this panel/);
    } finally {
      off();
      vi.mocked(presence.connected).mockReset();
      presence.forgetAll();
    }
  });

  it("refuses a protocol that is not a number in range", async () => {
    const { key, nodeId } = await enrolled();
    for (const protocol of [0, -1, 1.5, "2", 1001, null]) {
      const c = await (await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })).json();
      const res = await call(routes.session, "/api/runner/session", {
        nodeId,
        nonce: NONCE,
        challenge: c.challenge,
        signature: signBytes(key.privateKeyPem, statement("session", nodeId, NONCE, c.challenge, c.generation)),
        runnerVersion: "1.0.0",
        protocol,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("sessions", () => {
  it("opens a session for a signed challenge, and tells the runner the panel's generation, signed", async () => {
    const { key, nodeId, enrollment } = await enrolled();
    const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE });
    const { challenge, generation, signature } = await c.json();
    expect(verifyBytes(enrollment.panelPublicKey, statement("challenge", nodeId, NONCE, challenge, generation), signature)).toBe(
      true,
    );
    const token = await session(nodeId, key);
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);
  });

  it("tells the runner how long its session lasts, not when by the panel's clock", async () => {
    const { key, nodeId } = await enrolled();
    const c = await (await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })).json();
    const s = await call(routes.session, "/api/runner/session", {
      nodeId,
      challenge: c.challenge,
      signature: signBytes(key.privateKeyPem, statement("session", nodeId, NONCE, c.challenge, c.generation)),
      nonce: NONCE,
      runnerVersion: "1.0.0",
    });
    const body = await s.json();
    expect(body).toMatchObject({ expiresInMs: 5 * 60_000, renewInMs: 2 * 60_000 });
    expect(body).not.toHaveProperty("expiresAt");
  });

  it("signs the runner's nonce into the challenge, and wants one", async () => {
    const { nodeId, enrollment } = await enrolled();
    const res = await call(routes.challenge, "/api/runner/session/challenge", { nodeId });
    expect(res.status).toBe(400);
    const { challenge, generation, signature } = await (
      await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })
    ).json();
    const other = b64url(sha256("another nonce"));
    expect(verifyBytes(enrollment.panelPublicKey, statement("challenge", nodeId, NONCE, challenge, generation), signature)).toBe(true);
    expect(verifyBytes(enrollment.panelPublicKey, statement("challenge", nodeId, other, challenge, generation), signature)).toBe(false);
  });

  it("opens a session only with the nonce the challenge was given for", async () => {
    const { key, nodeId } = await enrolled();
    const { challenge, generation } = await (
      await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })
    ).json();
    const other = b64url(sha256("another nonce"));
    const res = await call(routes.session, "/api/runner/session", {
      nodeId,
      nonce: other,
      challenge,
      signature: signBytes(key.privateKeyPem, statement("session", nodeId, other, challenge, generation)),
      runnerVersion: "1.0.0",
    });
    expect(res.status).toBe(401);
  });

  it("refuses a challenge signed by another key", async () => {
    const { nodeId } = await enrolled();
    const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE });
    const { challenge, generation } = await c.json();
    const res = await call(routes.session, "/api/runner/session", {
      nodeId,
      challenge,
      signature: signBytes(generateKeyPair().privateKeyPem, statement("session", nodeId, NONCE, challenge, generation)),
      nonce: NONCE,
      runnerVersion: "1.0.0",
    });
    expect(res.status).toBe(401);
  });

  it("takes a challenge once, and only for the node it was given to", async () => {
    const a = await enrolled("node-a");
    const b = await enrolled("node-b");
    const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId: a.nodeId, nonce: NONCE });
    const { challenge, generation } = await c.json();

    const asB = await call(routes.session, "/api/runner/session", {
      nodeId: b.nodeId,
      challenge,
      signature: signBytes(b.key.privateKeyPem, statement("session", b.nodeId, NONCE, challenge, generation)),
      nonce: NONCE,
      runnerVersion: "1.0.0",
    });
    expect(asB.status).toBe(401);

    const body = {
      nodeId: a.nodeId,
      challenge,
      signature: signBytes(a.key.privateKeyPem, statement("session", a.nodeId, NONCE, challenge, generation)),
      nonce: NONCE,
      runnerVersion: "1.0.0",
    };
    // A failed attempt by someone else does not use it up; A's own does.
    expect((await call(routes.session, "/api/runner/session", body)).status).toBe(200);
    expect((await call(routes.session, "/api/runner/session", body)).status).toBe(401);
  });

  it("refuses a challenge that ran out, or one the panel did not make", async () => {
    const { key, nodeId } = await enrolled();
    const c = await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE });
    const { challenge, generation } = await c.json();
    const body = (ch: string) => ({
      nodeId,
      challenge: ch,
      signature: signBytes(key.privateKeyPem, statement("session", nodeId, NONCE, ch, generation)),
      nonce: NONCE,
      runnerVersion: "1.0.0",
    });
    const bytes = Buffer.from(challenge, "base64url");
    bytes[bytes.length - 1] ^= 1;
    expect((await call(routes.session, "/api/runner/session", body(b64url(bytes)))).status).toBe(401);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect((await call(routes.session, "/api/runner/session", body(challenge))).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a challenge for a node that is not there or not enrolled", async () => {
    const pending = await nodes.addNode("node-p", await nodeMaker(admin.toString()));
    for (const nodeId of [new mongoose.Types.ObjectId().toString(), pending.nodeId, "../../etc"]) {
      const res = await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE });
      expect([400, 403]).toContain(res.status);
    }
  });

  it("refuses a session of one node used for another", async () => {
    const a = await enrolled("node-a");
    const b = await enrolled("node-b");
    const tokenA = await session(a.nodeId, a.key);
    for (const [handler, path] of [
      [routes.heartbeat, "/api/runner/heartbeat"],
      [routes.orders, "/api/runner/orders"],
      [routes.answer, "/api/runner/answer"],
    ] as const) {
      const res = await call(handler, path, { after: 0 }, as(tokenA, b.nodeId));
      expect(res.status).toBe(401);
    }
  });

  it.each([
    ["no session", {}],
    ["a made-up session", { authorization: `Bearer ${b64url(sha256("made up"))}` }],
    ["a session without the node", { authorization: "Bearer x" }],
  ])("refuses a runner route with %s", async (_what, headers) => {
    const { nodeId } = await enrolled();
    for (const [handler, path] of [
      [routes.heartbeat, "/api/runner/heartbeat"],
      [routes.orders, "/api/runner/orders"],
      [routes.answer, "/api/runner/answer"],
      [routes.events, "/api/runner/events"],
      [routes.channel, "/api/runner/channel"],
    ] as const) {
      const res = await call(handler, path, {}, { "x-aethera-node": nodeId, ...headers });
      expect(res.status).toBe(401);
    }
  });

  it("refuses a node's calls past those a node has in a minute, and no other node's", async () => {
    const loud = await enrolled("node-a");
    const calm = await enrolled("node-b");
    const ofLoud = as(await session(loud.nodeId, loud.key), loud.nodeId);
    const ofCalm = as(await session(calm.nodeId, calm.key), calm.nodeId);
    for (let i = 0; i < limits.RATES.perNode; i++) limits.withinRate("nodes", loud.nodeId, limits.RATES.perNode, 60_000);
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, ofLoud)).status).toBe(429);
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, ofCalm)).status).toBe(200);
  });

  it("ends a session when it runs out", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 6 * 60_000);
      expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a panel key sealed under another JWT_SECRET", () => {
  it("is named once in the log, not on every request", async () => {
    const { nodeId } = await enrolled();
    const secret = process.env.JWT_SECRET;
    identity.forgetPanelIdentity();
    process.env.JWT_SECRET = "another-secret-that-is-also-long-enough-for-hmac";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 3; i++) {
        expect((await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })).status).toBe(500);
      }
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toMatch(/JWT_SECRET/);
    } finally {
      error.mockRestore();
      process.env.JWT_SECRET = secret;
      identity.forgetPanelIdentity();
    }
  });
});

describe("revoking a node", () => {
  it("ends its sessions at once, closes its channel, and refuses it from then on", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);

    const stream = await call(routes.channel, "/api/runner/channel", {}, as(token, nodeId), {
      signal: new AbortController().signal,
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    await reader.read(); // ": connected"

    const pending = outbox.sendOrder(nodeId, "node.version", {}).then(
      () => "answered",
      (err: Error) => err.message,
    );
    await new Promise((r) => setTimeout(r, 50));
    await nodes.revokeNode(nodeId, admin.toString());

    expect(await pending).toMatch(/revoked/i);
    let ended = false;
    for (let i = 0; i < 10 && !ended; i++) ended = (await reader.read()).done;
    expect(ended).toBe(true);
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(401);
    expect((await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE })).status).toBe(403);
    expect(await ProjectLogModel.findOne({ action: "NODE_REVOKED" })).not.toBeNull();
  });
});

describe("a revoke while a runner connects", () => {
  /** A request whose body arrives only when the test says so: the route has authenticated by then. */
  function held(path: string, headers: Record<string, string>) {
    let release!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        release = () => {
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        };
      },
    });
    const req = new NextRequest(`https://panel.example.com${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      duplex: "half",
    } as never);
    return { req, release: () => release() };
  }

  it.each([
    ["the order stream", "channel", "/api/runner/channel"],
    ["a long poll", "orders", "/api/runner/orders"],
  ] as const)("does not open %s for a node revoked after its session was checked", async (_what, route, path) => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    vi.mocked(presence.connected).mockClear();

    const { req, release } = held(path, as(token, nodeId));
    const pending = routes[route](req, { params: Promise.resolve({}) });
    await new Promise((r) => setTimeout(r, 100));
    await nodes.revokeNode(nodeId, admin.toString());
    release();

    const res = await pending;
    expect(res.status).toBe(401);
    expect(presence.connected).not.toHaveBeenCalled();
    expect(outbox.pendingOrders(nodeId)).toEqual([]);
  });

  it("gives no order to a node that is not active", async () => {
    const { nodeId } = await enrolled();
    const pendingNode = await nodes.addNode("node-p", await nodeMaker(admin.toString()));
    await nodes.revokeNode(nodeId, admin.toString());
    for (const id of [nodeId, pendingNode.nodeId, new mongoose.Types.ObjectId().toString()]) {
      await expect(outbox.sendOrder(id, "node.version", {}, 2_000)).rejects.toMatchObject({ code: "NOT_ACTIVE" });
      expect(outbox.pendingOrders(id)).toEqual([]);
    }
  });
});

describe("orders and sessions", () => {
  it("keeps its order ids growing across a restart, even with the clock set back", async () => {
    const { nodeId } = await enrolled();
    const pendingId = async () => {
      void outbox.sendOrder(nodeId, "node.version", {}, 60_000).catch(() => {});
      for (let i = 0; i < 100 && !outbox.pendingOrders(nodeId).length; i++) await new Promise((r) => setTimeout(r, 10));
      const [order] = outbox.pendingOrders(nodeId);
      outbox.dropNode(nodeId, "test");
      return order.id;
    };
    const before = await pendingId();

    // A restart, with a clock that now runs a day behind.
    outbox.dropAll();
    globalThis.aetheraRunnerOutbox = undefined;
    identity.forgetPanelIdentity();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 24 * 3600_000);
      expect(await pendingId()).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets only so many orders wait for a node that does not answer, and none of them for another", async () => {
    const { nodeId } = await enrolled("node-a");
    const { nodeId: other } = await enrolled("node-b");
    const given = Array.from({ length: 257 }, () => outbox.sendOrder(nodeId, "node.version", {}, 60_000).then(() => "done", (err) => err.code));
    expect(await given[256]).toBe("BUSY");
    expect(outbox.pendingOrders(nodeId)).toHaveLength(256);
    const last = outbox.sendOrder(other, "node.version", {}, 60_000).catch(() => {});
    await vi.waitFor(() => expect(outbox.pendingOrders(other)).toHaveLength(1));
    outbox.dropNode(nodeId, "test");
    outbox.dropNode(other, "test");
    await Promise.all([...given, last]);
  });

  it("signs every order for the session that fetches it", async () => {
    const { key, nodeId, enrollment } = await enrolled();
    const token = await session(nodeId, key);
    void outbox.sendOrder(nodeId, "node.version", {}).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));

    const fetch = async (t: string) =>
      (await (await call(routes.orders, "/api/runner/orders", { after: 0 }, as(t, nodeId))).json()).orders;
    const first = openOrder((await fetch(token))[0], enrollment.panelPublicKey, nodeId);
    expect(first.session).toBe(NONCE);

    const nonce = b64url(sha256("the next nonce"));
    const c = await (await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce })).json();
    const s = await call(routes.session, "/api/runner/session", {
      nodeId,
      nonce,
      challenge: c.challenge,
      signature: signBytes(key.privateKeyPem, statement("session", nodeId, nonce, c.challenge, c.generation)),
      runnerVersion: "1.0.0",
    });
    const again = openOrder((await fetch((await s.json()).token))[0], enrollment.panelPublicKey, nodeId);
    expect(again.id).toBe(first.id);
    expect(again.session).toBe(nonce);
    outbox.dropNode(nodeId, "test");
  });
});

describe("orders", () => {
  it("hands out signed orders by long poll and takes the answer", async () => {
    const { key, nodeId, enrollment } = await enrolled();
    const token = await session(nodeId, key);

    const answer = outbox.sendOrder(nodeId, "node.version", {});
    const poll = await call(routes.orders, "/api/runner/orders", { after: 0 }, as(token, nodeId));
    expect(poll.status).toBe(200);
    const { orders } = await poll.json();
    expect(orders).toHaveLength(1);
    const order = openOrder(orders[0], enrollment.panelPublicKey, nodeId);
    expect(order.type).toBe("node.version");

    const res = await call(
      routes.answer,
      "/api/runner/answer",
      { orderId: order.id, ok: true, result: { version: "1.0.1" } },
      as(token, nodeId),
    );
    expect(res.status).toBe(200);
    await expect(answer).resolves.toEqual({ version: "1.0.1" });
  });

  it("streams orders on the channel", async () => {
    const { key, nodeId, enrollment } = await enrolled();
    const token = await session(nodeId, key);
    const ac = new AbortController();
    const stream = await call(routes.channel, "/api/runner/channel", {}, as(token, nodeId), { signal: ac.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    const first = decoder.decode((await reader.read()).value);
    expect(first.startsWith(":")).toBe(true);

    void outbox.sendOrder(nodeId, "node.capacity", {}).catch(() => {});
    let text = "";
    while (!text.includes("\n\n") || !text.includes("event: order")) {
      text += decoder.decode((await reader.read()).value);
    }
    const data = text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
    expect(openOrder(JSON.parse(data), enrollment.panelPublicKey, nodeId).type).toBe("node.capacity");
    ac.abort();
  });

  it("keeps one order stream per node: a new one closes the one before", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    const open = async () => {
      const res = await call(routes.channel, "/api/runner/channel", {}, as(token, nodeId), {
        signal: new AbortController().signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read(); // ": connected"
      return reader;
    };
    const ended = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      for (let i = 0; i < 10; i++) {
        const next = await Promise.race([reader.read(), new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 300))]);
        if (next === "waiting") return false;
        if (next.done) return true;
      }
      return false;
    };

    const first = await open();
    const second = await open();
    expect(await ended(first)).toBe(true);
    const third = await open();
    expect(await ended(second)).toBe(true);
    expect(await ended(third)).toBe(false);
    await third.cancel();
  });

  it("keeps one long poll per node: a new one ends the one before", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    const started = Date.now();
    const first = call(routes.orders, "/api/runner/orders", { after: 0 }, as(token, nodeId));
    await new Promise((r) => setTimeout(r, 100));
    const ac = new AbortController();
    const second = call(routes.orders, "/api/runner/orders", { after: 0 }, as(token, nodeId), { signal: ac.signal });

    const res = await first;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await res.json()).toEqual({ orders: [] });
    ac.abort();
    await second;
  });

  it("refuses an answer that does not fit the order", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    const answer = outbox.sendOrder(nodeId, "node.capacity", {});
    const poll = await (await call(routes.orders, "/api/runner/orders", { after: 0 }, as(token, nodeId))).json();
    const orderId = JSON.parse(Buffer.from(poll.orders[0].order, "base64url").toString()).id;

    const res = await call(
      routes.answer,
      "/api/runner/answer",
      { orderId, ok: true, result: { memory: { total: 1, free: 2 }, cores: 1, disk: { data: null, backup: null } } },
      as(token, nodeId),
    );
    expect(res.status).toBe(400);
    await expect(answer).rejects.toThrow(/answer/i);
  });

  it("does not take an answer for another node's order", async () => {
    const a = await enrolled("node-a");
    const b = await enrolled("node-b");
    const tokenB = await session(b.nodeId, b.key);
    const tokenA = await session(a.nodeId, a.key);
    const answer = outbox.sendOrder(a.nodeId, "node.version", {});
    const poll = await (await call(routes.orders, "/api/runner/orders", { after: 0 }, as(tokenA, a.nodeId))).json();
    const orderId = JSON.parse(Buffer.from(poll.orders[0].order, "base64url").toString()).id;

    const res = await call(
      routes.answer,
      "/api/runner/answer",
      { orderId, ok: true, result: { version: "9.9.9" } },
      as(tokenB, b.nodeId),
    );
    expect(res.status).toBe(404);
    void answer.catch(() => {});
    outbox.dropNode(a.nodeId, "test");
  });

  describe("a large answer", () => {
    /** A body of `size` bytes whose reading the test sees, held open until `release`. */
    function watchedBody(size: number) {
      const seen = { pulled: 0 };
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          seen.pulled++;
          if (seen.pulled === 1) await held;
          controller.enqueue(new Uint8Array(Math.min(size, 64 * 1024)).fill(32));
          size -= 64 * 1024;
          if (size <= 0) controller.close();
        },
      }, { highWaterMark: 0 });
      return { stream, seen, release };
    }

    function answerWith(token: string, nodeId: string, orderId: number, body: ReadableStream<Uint8Array>, size: number) {
      const req = new NextRequest("https://panel.example.com/api/runner/answer", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(size),
          "x-aethera-order": String(orderId),
          ...as(token, nodeId),
        },
        body,
        duplex: "half",
      } as never);
      return routes.answer(req, { params: Promise.resolve({}) });
    }

    async function waitingOrder(nodeId: string, token: string, type: "node.version" | "containers.tailLogs") {
      const answer = outbox.sendOrder(nodeId, type, type === "node.version" ? {} : { containerId: "a".repeat(64), lines: 10 });
      void answer.catch(() => {});
      const poll = await (await call(routes.orders, "/api/runner/orders", { after: 0 }, as(token, nodeId))).json();
      return JSON.parse(Buffer.from(poll.orders.at(-1).order, "base64url").toString()).id as number;
    }

    it("for an order that is not waiting is refused before its body is read", async () => {
      const { key, nodeId } = await enrolled();
      const token = await session(nodeId, key);
      const body = watchedBody(4 * 1024 * 1024);
      const res = await answerWith(token, nodeId, 424242, body.stream, 4 * 1024 * 1024);
      expect(res.status).toBe(404);
      expect(body.seen.pulled).toBe(0);
      body.release();
    });

    it("for an order whose answer is small is refused before its body is read", async () => {
      const { key, nodeId } = await enrolled();
      const token = await session(nodeId, key);
      const orderId = await waitingOrder(nodeId, token, "node.version");
      const body = watchedBody(1024 * 1024);
      const res = await answerWith(token, nodeId, orderId, body.stream, 1024 * 1024);
      expect(res.status).toBe(413);
      expect(body.seen.pulled).toBe(0);
      body.release();
      outbox.dropNode(nodeId, "test");
    });

    it("is read at most two at a time per node; a third is asked to come again", async () => {
      const { key, nodeId } = await enrolled();
      const token = await session(nodeId, key);
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push(await waitingOrder(nodeId, token, "containers.tailLogs"));
      const bodies = ids.map(() => watchedBody(1024 * 1024));
      const first = answerWith(token, nodeId, ids[0], bodies[0].stream, 1024 * 1024);
      const second = answerWith(token, nodeId, ids[1], bodies[1].stream, 1024 * 1024);
      await new Promise((r) => setTimeout(r, 50));
      const third = await answerWith(token, nodeId, ids[2], bodies[2].stream, 1024 * 1024);
      expect(third.status).toBe(429);
      expect(bodies[2].seen.pulled).toBe(0);
      for (const b of bodies) b.release();
      // Not JSON, so refused; what matters is that they were read.
      expect((await first).status).toBe(400);
      expect((await second).status).toBe(400);
      outbox.dropNode(nodeId, "test");
    });

    it("of stream data is read at most two at a time per node", async () => {
      const { key, nodeId } = await enrolled();
      const token = await session(nodeId, key);
      const push = (body: ReadableStream<Uint8Array>) =>
        routes.stream(
          new NextRequest("https://panel.example.com/api/runner/stream", {
            method: "POST",
            headers: { "content-type": "application/json", "content-length": String(1024 * 1024), ...as(token, nodeId) },
            body,
            duplex: "half",
          } as never),
          { params: Promise.resolve({}) },
        );
      const bodies = [0, 1, 2].map(() => watchedBody(1024 * 1024));
      const first = push(bodies[0].stream);
      const second = push(bodies[1].stream);
      await new Promise((r) => setTimeout(r, 50));
      const third = await push(bodies[2].stream);
      expect(third.status).toBe(429);
      expect(bodies[2].seen.pulled).toBe(0);
      for (const b of bodies) b.release();
      await first;
      await second;
    });

    it("whose body names another order than its header is refused", async () => {
      const { key, nodeId } = await enrolled();
      const token = await session(nodeId, key);
      const orderId = await waitingOrder(nodeId, token, "node.version");
      const res = await call(
        routes.answer,
        "/api/runner/answer",
        { orderId: orderId + 1, ok: true, result: { version: "1.0.1" } },
        { ...as(token, nodeId), "x-aethera-order": String(orderId) },
      );
      expect(res.status).toBe(400);
      outbox.dropNode(nodeId, "test");
    });
  });

  it("gives no order that is not on the list", () => {
    expect(() => outbox.sendOrder("65f0000000000000000000a1", "docker.exec" as never, {})).toThrow();
  });

  it("refuses a body that is not a list of container events", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    const res = await call(routes.events, "/api/runner/events", { type: "server.started" }, as(token, nodeId));
    expect(res.status).toBe(400);
  });
});

describe("bulk pieces", () => {
  it("takes a piece with its checksum for a transfer of this node, and nothing else", async () => {
    const a = await enrolled("node-a");
    const b = await enrolled("node-b");
    const tokenA = await session(a.nodeId, a.key);
    const tokenB = await session(b.nodeId, b.key);
    const got: Uint8Array[] = [];
    const transfer = bulk.openUpload(a.nodeId, { pieces: 2, onPiece: async (_i, bytes) => void got.push(bytes) });
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const put = (token: string, nodeId: string, body: Uint8Array, hash: string, index = "0") =>
      call(routes.bulkPut, `/api/runner/bulk/${transfer}/${index}`, undefined, {
        ...as(token, nodeId),
        "content-type": "application/octet-stream",
        "content-length": String(body.byteLength),
        [PIECE_HASH_HEADER]: hash,
      }, { method: "PUT", raw: Buffer.from(body), params: { transfer, index } });

    expect((await put(tokenB, b.nodeId, bytes, b64url(sha256(bytes)))).status).toBe(404);
    expect((await put(tokenA, a.nodeId, bytes, b64url(sha256(new Uint8Array([9]))))).status).toBe(400);
    expect((await put(tokenA, a.nodeId, bytes, b64url(sha256(bytes)), "7")).status).toBe(404);
    expect((await put(tokenA, a.nodeId, bytes, b64url(sha256(bytes)))).status).toBe(200);
    expect(got).toEqual([bytes]);
  });

  it("refuses a piece larger than a piece may be", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    const transfer = bulk.openUpload(nodeId, { pieces: 1, onPiece: async () => {} });
    const res = await call(routes.bulkPut, `/api/runner/bulk/${transfer}/0`, undefined, {
      ...as(token, nodeId),
      "content-type": "application/octet-stream",
      "content-length": String(9 * 1024 * 1024),
      [PIECE_HASH_HEADER]: b64url(sha256("x")),
    }, { method: "PUT", raw: Buffer.alloc(9 * 1024 * 1024), params: { transfer, index: "0" } });
    expect(res.status).toBe(413);
  });

  it("hands a piece of a download with its checksum", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    const bytes = new Uint8Array([5, 6, 7]);
    const transfer = bulk.openDownload(nodeId, { pieces: 1, piece: async () => bytes });
    const res = await call(routes.bulkGet, `/api/runner/bulk/${transfer}/0`, undefined, as(token, nodeId), {
      method: "GET",
      params: { transfer, index: "0" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get(PIECE_HASH_HEADER)).toBe(b64url(sha256(bytes)));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });
});

describe("a runner's session outside the runner routes (design 6.5)", () => {
  it("opens no route of a user: not as a bearer token, not as the login cookie", async () => {
    const { key, nodeId } = await enrolled();
    const token = await session(nodeId, key);
    // It works where it belongs.
    expect((await call(routes.heartbeat, "/api/runner/heartbeat", {}, as(token, nodeId))).status).toBe(200);

    const userRoutes: [string, Handler, string, Record<string, string>][] = [
      ["GET", (await import("@/app/api/nodes/route")).GET as unknown as Handler, "/api/nodes", {}],
      ["POST", (await import("@/app/api/nodes/[id]/revoke/route")).POST as unknown as Handler, `/api/nodes/${nodeId}/revoke`, { id: nodeId }],
      ["POST", (await import("@/app/api/nodes/[id]/update/route")).POST as unknown as Handler, `/api/nodes/${nodeId}/update`, { id: nodeId }],
      ["POST", (await import("@/app/api/nodes/[id]/remove/route")).POST as unknown as Handler, `/api/nodes/${nodeId}/remove`, { id: nodeId }],
    ];
    for (const [method, handler, path, params] of userRoutes) {
      for (const headers of [as(token, nodeId), { cookie: `access_token=${token}` }]) {
        const res = await call(handler, path, method === "GET" ? undefined : { leaveData: true }, headers, { method, params });
        expect(res.status, `${method} ${path}`).toBe(401);
      }
    }
    expect((await NodeModel.findById(nodeId).lean())?.state).toBe("active");
  });
});

describe("the middleware", () => {
  it("leaves runner routes and the install script to themselves", async () => {
    const { middleware, config } = await import("@/middleware");
    for (const path of ["/api/runner/heartbeat", "/api/runner/enroll", "/api/nodes/install.sh"]) {
      const res = await middleware(new NextRequest(`https://panel.example.com${path}`, { method: "POST" }));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-middleware-next")).toBe("1");
    }
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    expect(matcher.test("/api/runner/bulk/x/0")).toBe(false);
    expect(matcher.test("/api/nodes/install.sh")).toBe(false);
    expect(matcher.test("/api/nodes")).toBe(true);
    expect(matcher.test("/admin/nodes")).toBe(true);
  });

  it("leaves out the install script's exact path only", async () => {
    const { config } = await import("@/middleware");
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/api/nodes/installXsh", "/api/nodes/install.sh/revoke", "/api/nodes/install.shx"]) {
      expect(matcher.test(path), path).toBe(true);
    }
    expect(matcher.test("/api/nodes/install.sh")).toBe(false);
    expect(matcher.test("/api/runner/session/challenge")).toBe(false);
  });

  it("leaves out the favicon's exact path only", async () => {
    const { config } = await import("@/middleware");
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/faviconXico", "/favicon.ico/x", "/favicon.icon"]) {
      expect(matcher.test(path), path).toBe(true);
    }
    expect(matcher.test("/favicon.ico")).toBe(false);
  });
});

describe("the order channel to a runner that reads slowly", () => {
  it("gets an order of the largest size through, behind one that filled what the stream queues", async () => {
    const { ORDER_MAX_CHARS } = await import("@/host/protocol/messages");
    const { key, nodeId, enrollment } = await enrolled();
    const token = await session(nodeId, key);
    const ac = new AbortController();
    const stream = await call(routes.channel, "/api/runner/channel", {}, as(token, nodeId), { signal: ac.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value).startsWith(":")).toBe(true);

    // The runner reads nothing while both come: the first fills the stream's
    // queue, the second (as large as an order may travel) waits behind it.
    void outbox.sendOrder(nodeId, "node.capacity", { padding: "a".repeat(256 * 1024) }).catch(() => {});
    // Base64 makes four characters of three bytes; the rest of the order is less than 1 KiB.
    const padding = "b".repeat(Math.floor((ORDER_MAX_CHARS * 3) / 4) - 1024);
    void outbox.sendOrder(nodeId, "node.version", { padding }).catch(() => {});
    for (let i = 0; i < 200 && outbox.pendingCount(nodeId) < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(outbox.pendingCount(nodeId)).toBe(2);

    let text = "";
    for (;;) {
      await new Promise((r) => setTimeout(r, 5));
      const next = await reader.read();
      if (next.done) break;
      text += decoder.decode(next.value, { stream: true });
      if ((text.match(/event: order\n/g) ?? []).length === 2 && text.endsWith("\n\n")) break;
    }
    ac.abort();

    expect(text).not.toContain("event: end");
    const orders = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as { order: string });
    expect(orders).toHaveLength(2);
    expect(orders[1].order.length).toBeGreaterThan(ORDER_MAX_CHARS - 4096);
    const big = openOrder(orders[1], enrollment.panelPublicKey, nodeId);
    expect(big.type).toBe("node.version");
    expect((big.args as { padding: string }).padding).toHaveLength(padding.length);
  }, 60_000);
});
