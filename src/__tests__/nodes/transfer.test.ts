import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { generateKeyPair, signBytes, type KeyPair } from "@/host/protocol/keys";
import { b64url, sha256, sha256Hex } from "@/host/protocol/codec";
import {
  DECLARED_SIZE_HEADER,
  PIECE_BYTES,
  PIECE_HASH_HEADER,
  PIECE_LAST_HEADER,
  statement,
  TOTAL_BYTES_HEADER,
  TOTAL_HASH_HEADER,
} from "@/host/protocol/messages";
import { nodeMaker } from "./maker";

// Bulk data between panel and node, the panel's side: pieces of at most
// 8 MiB, each checked, taken in order; one sent again after a cut is
// answered without being used twice; the whole is checked at the end.

vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  connected: vi.fn(),
}));

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let transfer: typeof import("@/lib/nodes/transfer");
let limits: typeof import("@/lib/nodes/limits");
let sessions: typeof import("@/lib/nodes/sessions");
let presence: typeof import("@/lib/nodes/presence");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const routes = {} as Record<"enroll" | "challenge" | "session" | "put" | "get", Handler>;
const admin = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  transfer = await import("@/lib/nodes/transfer");
  limits = await import("@/lib/nodes/limits");
  sessions = await import("@/lib/nodes/sessions");
  presence = await import("@/lib/nodes/presence");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  routes.enroll = (await import("@/app/api/runner/enroll/route")).POST as Handler;
  routes.challenge = (await import("@/app/api/runner/session/challenge/route")).POST as Handler;
  routes.session = (await import("@/app/api/runner/session/route")).POST as Handler;
  const bulk = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  routes.put = bulk.PUT as unknown as Handler;
  routes.get = bulk.GET as unknown as Handler;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  limits.resetRateLimits();
  sessions.resetSessions();
  presence.forgetAll();
  transfer.forgetTransfers();
});

const NONCE = b64url(sha256("the runner's nonce"));

function call(
  handler: Handler,
  path: string,
  body: unknown,
  headers: Record<string, string>,
  init: { method?: string; raw?: Buffer; params?: Record<string, string> } = {},
): Promise<Response> {
  const req = new NextRequest(`https://panel.example.com${path}`, {
    method: init.method ?? "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.9", ...headers },
    body: (init.raw as BodyInit | undefined) ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return handler(req, { params: Promise.resolve(init.params ?? {}) });
}

interface Runner {
  nodeId: string;
  headers: Record<string, string>;
}

async function runner(name = "node-a"): Promise<Runner> {
  const key: KeyPair = generateKeyPair();
  const { token } = await nodes.addNode(name, await nodeMaker(admin.toString()));
  const proof = signBytes(key.privateKeyPem, statement("enroll", sha256Hex(token), key.publicKey));
  const e = await call(routes.enroll, "/api/runner/enroll", { token, publicKey: key.publicKey, proof, runnerVersion: "1.0.0" }, {});
  const { nodeId } = await e.json();
  const c = await (await call(routes.challenge, "/api/runner/session/challenge", { nodeId, nonce: NONCE }, {})).json();
  const signature = signBytes(key.privateKeyPem, statement("session", nodeId, NONCE, c.challenge, c.generation));
  const s = await call(routes.session, "/api/runner/session", {
    nodeId,
    nonce: NONCE,
    challenge: c.challenge,
    signature,
    runnerVersion: "1.0.0",
  }, {});
  const { token: session } = await s.json();
  return { nodeId, headers: { authorization: `Bearer ${session}`, "x-aethera-node": nodeId } };
}

/** A piece as a runner sends it, with whatever headers a test wants on top. */
function put(r: Runner, id: string, index: number, bytes: Uint8Array, extra: Record<string, string> = {}) {
  return call(routes.put, `/api/runner/bulk/${id}/${index}`, undefined, {
    ...r.headers,
    "content-type": "application/octet-stream",
    "content-length": String(bytes.byteLength),
    [PIECE_HASH_HEADER]: b64url(sha256(bytes)),
    ...extra,
  }, { method: "PUT", raw: Buffer.from(bytes), params: { transfer: id, index: String(index) } });
}

/**
 * A piece whose body is a stream that says whether it was read; with `hold`,
 * its bytes come only once `release` is called.
 */
async function streamedPut(
  r: Runner,
  id: string,
  index: number,
  bytes: Uint8Array,
  options: { hold?: boolean } = {},
) {
  let pulled = false;
  let release!: () => void;
  const released = new Promise<void>((res) => (release = res));
  if (!options.hold) release();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        pulled = true;
        await released;
        controller.enqueue(bytes);
        controller.close();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
  const req = new NextRequest(`https://panel.example.com/api/runner/bulk/${id}/${index}`, {
    method: "PUT",
    headers: {
      ...r.headers,
      "x-forwarded-for": "10.0.0.9",
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
      [PIECE_HASH_HEADER]: b64url(sha256(bytes)),
    },
    body,
    duplex: "half",
  } as ConstructorParameters<typeof NextRequest>[1]);
  const res = routes.put(req, { params: Promise.resolve({ transfer: id, index: String(index) }) });
  return { res, pulled: () => pulled, release };
}

function get(r: Runner, id: string, index: number) {
  return call(routes.get, `/api/runner/bulk/${id}/${index}`, undefined, r.headers, {
    method: "GET",
    params: { transfer: id, index: String(index) },
  });
}

/** `bytes` cut into pieces, the last with the totals, as a runner pushes them. */
function pieces(bytes: Uint8Array): { piece: Uint8Array; headers: Record<string, string> }[] {
  const out: { piece: Uint8Array; headers: Record<string, string> }[] = [];
  for (let at = 0; at < bytes.byteLength || out.length === 0; at += PIECE_BYTES) {
    const piece = bytes.subarray(at, Math.min(at + PIECE_BYTES, bytes.byteLength));
    const last = at + PIECE_BYTES >= bytes.byteLength;
    out.push({
      piece,
      headers: last
        ? {
            [PIECE_LAST_HEADER]: "1",
            [TOTAL_BYTES_HEADER]: String(bytes.byteLength),
            [TOTAL_HASH_HEADER]: b64url(sha256(bytes)),
          }
        : {},
    });
  }
  return out;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

const MiB = 1024 * 1024;

describe("a file a node sends to the panel", () => {
  it("arrives whole in pieces, checked against the totals of its last piece", async () => {
    const r = await runner();
    const data = randomBytes(20 * MiB + 123);
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    const read = readAll(incoming.stream);
    const parts = pieces(data);
    for (const [i, p] of parts.entries()) {
      const extra = i === 0 ? { [DECLARED_SIZE_HEADER]: String(data.byteLength), ...p.headers } : p.headers;
      expect((await put(r, incoming.id, i, p.piece, extra)).status).toBe(200);
    }
    expect(await incoming.started).toEqual({ size: data.byteLength });
    const got = await read;
    expect(sha256Hex(got)).toBe(sha256Hex(data));
    expect(await incoming.complete).toEqual({ bytes: data.byteLength, sha256: b64url(sha256(data)) });
  });

  it("acknowledges a piece sent again after a cut, and uses it once", async () => {
    const r = await runner();
    const data = randomBytes(3 * MiB);
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    const read = readAll(incoming.stream);
    const first = data.subarray(0, 2 * MiB);
    const rest = data.subarray(2 * MiB);
    expect((await put(r, incoming.id, 0, first)).status).toBe(200);
    // The answer was lost: the runner sends the same piece again.
    expect((await put(r, incoming.id, 0, first)).status).toBe(200);
    const last = {
      [PIECE_LAST_HEADER]: "1",
      [TOTAL_BYTES_HEADER]: String(data.byteLength),
      [TOTAL_HASH_HEADER]: b64url(sha256(data)),
    };
    expect((await put(r, incoming.id, 1, rest, last)).status).toBe(200);
    // And again for the last one, whose answer was lost too.
    expect((await put(r, incoming.id, 1, rest, last)).status).toBe(200);
    expect(sha256Hex(await read)).toBe(sha256Hex(data));
  });

  it("takes no piece out of order, and no other piece under the number of one it took", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: MiB });
    void readAll(incoming.stream).catch(() => {});
    expect((await put(r, incoming.id, 1, new Uint8Array([1]))).status).toBe(409);
    expect((await put(r, incoming.id, 0, new Uint8Array([1]))).status).toBe(200);
    expect((await put(r, incoming.id, 0, new Uint8Array([2]))).status).toBe(409);
  });

  it("refuses more than it may hold, and the reader is told", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 3 * MiB });
    const read = readAll(incoming.stream).catch((err: unknown) => err);
    expect((await put(r, incoming.id, 0, randomBytes(2 * MiB))).status).toBe(200);
    expect((await put(r, incoming.id, 1, randomBytes(2 * MiB))).status).toBe(413);
    expect(await read).toMatchObject({ code: "TOO_LARGE" });
    expect((await put(r, incoming.id, 2, new Uint8Array([1]))).status).toBe(404);
  });

  it("refuses a size it says beyond what it may hold, before a byte is used", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: MiB });
    const started = incoming.started.catch((err) => err);
    const res = await put(r, incoming.id, 0, new Uint8Array([1]), { [DECLARED_SIZE_HEADER]: String(2 * MiB) });
    expect(res.status).toBe(413);
    expect(await started).toMatchObject({ code: "TOO_LARGE" });
  });

  it("fails the reader when the totals of the last piece do not match", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: MiB });
    const read = readAll(incoming.stream).catch((err: unknown) => err);
    const data = new Uint8Array([1, 2, 3]);
    const res = await put(r, incoming.id, 0, data, {
      [PIECE_LAST_HEADER]: "1",
      [TOTAL_BYTES_HEADER]: "3",
      [TOTAL_HASH_HEADER]: b64url(sha256("something else")),
    });
    expect(res.status).toBe(400);
    expect(String(await read)).toMatch(/does not match/);
  });

  it("takes an empty file as one empty last piece", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: MiB });
    const read = readAll(incoming.stream);
    const [only] = pieces(new Uint8Array(0));
    expect((await put(r, incoming.id, 0, only.piece, only.headers)).status).toBe(200);
    expect((await read).byteLength).toBe(0);
  });

  it("is closed when its reader goes away: the node's next piece finds nothing", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    expect((await put(r, incoming.id, 0, randomBytes(MiB))).status).toBe(200);
    await incoming.stream.cancel();
    expect((await put(r, incoming.id, 1, randomBytes(MiB))).status).toBe(404);
  });

  it("waits for a slow reader and then asks for the piece again", async () => {
    const before = transfer.transferTiming.roomWaitMs;
    transfer.transferTiming.roomWaitMs = 200;
    try {
      const r = await runner();
      const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
      // Nobody reads: the first piece fills the queue.
      expect((await put(r, incoming.id, 0, randomBytes(PIECE_BYTES))).status).toBe(200);
      const second = randomBytes(MiB);
      expect((await put(r, incoming.id, 1, second)).status).toBe(429);
      // The reader takes the first; the same piece again is taken now, once.
      const reader = incoming.stream.getReader();
      expect((await reader.read()).value?.byteLength).toBe(PIECE_BYTES);
      expect((await put(r, incoming.id, 1, second)).status).toBe(200);
      expect((await reader.read()).value?.byteLength).toBe(MiB);
    } finally {
      transfer.transferTiming.roomWaitMs = before;
    }
  });

  it("reads no byte of a piece that has to wait for its reader", async () => {
    const before = transfer.transferTiming.roomWaitMs;
    transfer.transferTiming.roomWaitMs = 100;
    try {
      const r = await runner();
      const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
      expect((await put(r, incoming.id, 0, randomBytes(PIECE_BYTES))).status).toBe(200);
      const { res, pulled } = await streamedPut(r, incoming.id, 1, randomBytes(MiB));
      expect((await res).status).toBe(429);
      expect(pulled()).toBe(false);
    } finally {
      transfer.transferTiming.roomWaitMs = before;
    }
  });

  it("lets one piece of a transfer in at a time; another is asked for again unread", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    const read = readAll(incoming.stream);
    const data = randomBytes(MiB);
    // The first is on its way: its bytes come slowly.
    const slow = await streamedPut(r, incoming.id, 0, data, { hold: true });
    await new Promise((res) => setTimeout(res, 20));
    const second = await streamedPut(r, incoming.id, 0, data);
    expect((await second.res).status).toBe(429);
    expect(second.pulled()).toBe(false);
    slow.release();
    expect((await slow.res).status).toBe(200);
    const last = {
      [PIECE_LAST_HEADER]: "1",
      [TOTAL_BYTES_HEADER]: String(data.byteLength),
      [TOTAL_HASH_HEADER]: b64url(sha256(data)),
    };
    expect((await put(r, incoming.id, 1, new Uint8Array(0), last)).status).toBe(200);
    expect(sha256Hex(await read)).toBe(sha256Hex(data));
  });

  it("is no business of another node", async () => {
    const a = await runner("node-a");
    const b = await runner("node-b");
    const incoming = transfer.receiveFromNode(a.nodeId, { maxBytes: MiB });
    expect((await put(b, incoming.id, 0, new Uint8Array([1]))).status).toBe(404);
  });
});

describe("a file the panel sends to a node", () => {
  async function fetchAll(r: Runner, id: string): Promise<{ data: Buffer; last: Response }> {
    const parts: Buffer[] = [];
    for (let i = 0; ; i++) {
      const res = await get(r, id, i);
      expect(res.status).toBe(200);
      const piece = Buffer.from(await res.arrayBuffer());
      expect(res.headers.get(PIECE_HASH_HEADER)).toBe(b64url(sha256(piece)));
      parts.push(piece);
      if (res.headers.get(PIECE_LAST_HEADER) === "1") return { data: Buffer.concat(parts), last: res };
    }
  }

  it("goes out in pieces from bytes, the last with the totals", async () => {
    const r = await runner();
    const data = randomBytes(17 * MiB);
    const outgoing = transfer.sendToNode(r.nodeId, data);
    expect(outgoing.size).toBe(data.byteLength);
    const { data: got, last } = await fetchAll(r, outgoing.id);
    expect(sha256Hex(got)).toBe(sha256Hex(data));
    expect(last.headers.get(TOTAL_BYTES_HEADER)).toBe(String(data.byteLength));
    expect(last.headers.get(TOTAL_HASH_HEADER)).toBe(b64url(sha256(data)));
  });

  it("goes out in pieces from a stream whose length nobody said", async () => {
    const r = await runner();
    const data = randomBytes(9 * MiB + 7);
    // Small chunks, as a file stream gives them.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < data.byteLength; at += 64 * 1024) controller.enqueue(data.subarray(at, at + 64 * 1024));
        controller.close();
      },
    });
    const outgoing = transfer.sendToNode(r.nodeId, stream);
    expect(outgoing.size).toBeNull();
    const { data: got, last } = await fetchAll(r, outgoing.id);
    expect(sha256Hex(got)).toBe(sha256Hex(data));
    expect(last.headers.get(TOTAL_HASH_HEADER)).toBe(b64url(sha256(data)));
  });

  it("gives the same piece again when it is asked for again after a cut, and no piece out of order", async () => {
    const r = await runner();
    const data = randomBytes(10 * MiB);
    const outgoing = transfer.sendToNode(r.nodeId, data);
    const once = Buffer.from(await (await get(r, outgoing.id, 0)).arrayBuffer());
    const again = Buffer.from(await (await get(r, outgoing.id, 0)).arrayBuffer());
    expect(again.equals(once)).toBe(true);
    expect((await get(r, outgoing.id, 2)).status).toBe(409);
    const second = await get(r, outgoing.id, 1);
    expect(second.headers.get(PIECE_LAST_HEADER)).toBe("1");
    expect((await get(r, outgoing.id, 0)).status).toBe(409);
  });

  it("sends an empty file as one empty last piece", async () => {
    const r = await runner();
    const outgoing = transfer.sendToNode(r.nodeId, new Uint8Array(0));
    const res = await get(r, outgoing.id, 0);
    expect(res.headers.get(PIECE_LAST_HEADER)).toBe("1");
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it("is no business of another node, and gone once closed", async () => {
    const a = await runner("node-a");
    const b = await runner("node-b");
    const outgoing = transfer.sendToNode(a.nodeId, new Uint8Array([1, 2]));
    expect((await get(b, outgoing.id, 0)).status).toBe(404);
    outgoing.close();
    expect((await get(a, outgoing.id, 0)).status).toBe(404);
  });
});

describe("transfers of one node", () => {
  it("are at most eight at a time", async () => {
    const r = await runner();
    for (let i = 0; i < transfer.TRANSFERS_PER_NODE; i++) transfer.sendToNode(r.nodeId, new Uint8Array([i]));
    expect(() => transfer.receiveFromNode(r.nodeId, { maxBytes: MiB })).toThrow(/too many transfers/i);
  });

  it("all end when the node is revoked", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: MiB });
    const read = readAll(incoming.stream).catch((err: unknown) => err);
    await nodes.revokeNode(r.nodeId, admin.toString());
    expect(await read).toBeInstanceOf(Error);
  });

  it("keep two of the eight for work the panel does itself", async () => {
    const r = await runner();
    expect(transfer.USER_TRANSFERS_PER_NODE).toBe(6);
    for (let i = 0; i < 3; i++) {
      transfer.sendToNode(r.nodeId, new Uint8Array([i]), { kind: "user-upload" });
      transfer.receiveFromNode(r.nodeId, { maxBytes: MiB }, { kind: "user-download", userId: `u${i}`, serverId: `s${i}` });
    }
    expect(() => transfer.sendToNode(r.nodeId, new Uint8Array([1]), { kind: "user-upload" })).toThrow(/too many transfers/i);
    expect(() =>
      transfer.receiveFromNode(r.nodeId, { maxBytes: MiB }, { kind: "user-download", userId: "u9", serverId: "s9" }),
    ).toThrow(/too many transfers/i);
    transfer.sendToNode(r.nodeId, new Uint8Array([1]), { kind: "panel" });
    transfer.receiveFromNode(r.nodeId, { maxBytes: MiB }, { kind: "panel" });
    expect(() => transfer.sendToNode(r.nodeId, new Uint8Array([1]), { kind: "panel" })).toThrow(/too many transfers/i);
  });

  it("let a user have two downloads open, from any node, and a server two", async () => {
    const a = await runner("node-a");
    const b = await runner("node-b");
    const down = (r: Runner, userId: string, serverId: string) =>
      transfer.receiveFromNode(r.nodeId, { maxBytes: MiB }, { kind: "user-download", userId, serverId });
    const first = down(a, "alice", "s1");
    down(b, "alice", "s2");
    expect(() => down(a, "alice", "s3")).toThrow(/try again when a download has finished/);
    expect(() => down(b, "alice", "s3")).toThrow(/try again when a download has finished/);
    down(a, "bob", "s1");
    expect(() => down(a, "carol", "s1")).toThrow(/try again when a download has finished/);
    // An upload is not a download.
    transfer.sendToNode(a.nodeId, new Uint8Array([1]), { kind: "user-upload", userId: "alice", serverId: "s1" });
    // One ends: Alice may again.
    first.close();
    down(a, "alice", "s3");
  });
});

describe("a transfer nothing moves in", () => {
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  let before: { idle: number; room: number };
  beforeEach(async () => {
    const bulk = await import("@/lib/nodes/bulk");
    before = { idle: bulk.bulkTiming.idleMs, room: transfer.transferTiming.roomWaitMs };
    bulk.bulkTiming.idleMs = 400;
    transfer.transferTiming.roomWaitMs = 120;
  });
  afterEach(async () => {
    const bulk = await import("@/lib/nodes/bulk");
    bulk.bulkTiming.idleMs = before.idle;
    transfer.transferTiming.roomWaitMs = before.room;
  });

  it("ends two minutes after its last piece moved", async () => {
    const bulk = await import("@/lib/nodes/bulk");
    expect(before.idle).toBe(2 * 60_000);
    const r = await runner();
    const outgoing = transfer.sendToNode(r.nodeId, randomBytes(10 * MiB));
    const first = await get(r, outgoing.id, 0);
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    await sleep(450);
    expect((await get(r, outgoing.id, 1)).status).toBe(404);
    expect(bulk.transferCount(r.nodeId)).toBe(0);
  });

  /** Other transfers of the node opened and closed, which looks at every transfer's time. */
  async function busyFor(r: Runner, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      transfer.sendToNode(r.nodeId, new Uint8Array([1])).close();
      await sleep(50);
    }
  }

  it("is not ended while a piece the node sends is on its way, however slowly it comes", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    const read = readAll(incoming.stream);
    const data = randomBytes(MiB);
    const slow = await streamedPut(r, incoming.id, 0, data, { hold: true });
    await busyFor(r, 700);
    slow.release();
    expect((await slow.res).status).toBe(200);
    const last = {
      [PIECE_LAST_HEADER]: "1",
      [TOTAL_BYTES_HEADER]: String(data.byteLength),
      [TOTAL_HASH_HEADER]: b64url(sha256(data)),
    };
    expect((await put(r, incoming.id, 1, new Uint8Array(0), last)).status).toBe(200);
    expect(sha256Hex(await read)).toBe(sha256Hex(data));
  });

  it("is not ended while a piece the node fetches is on its way, however slowly it goes", async () => {
    const r = await runner();
    const data = randomBytes(10 * MiB);
    const outgoing = transfer.sendToNode(r.nodeId, data);
    const first = await get(r, outgoing.id, 0);
    expect(first.status).toBe(200);
    // Its body has not gone yet.
    await busyFor(r, 700);
    const got = Buffer.from(await first.arrayBuffer());
    expect(got.equals(data.subarray(0, PIECE_BYTES))).toBe(true);
    const second = await get(r, outgoing.id, 1);
    expect(second.status).toBe(200);
    expect(second.headers.get(PIECE_LAST_HEADER)).toBe("1");
    await second.arrayBuffer();
  });

  it("is kept open while its pieces wait for a place to be read and its reader takes them", async () => {
    const r = await runner();
    // Two pieces of other transfers are being read, slowly: every place for one is taken.
    const others = [0, 1].map(() => transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB }));
    for (const other of others) void readAll(other.stream).catch(() => {});
    const held = await Promise.all(others.map((other) => streamedPut(r, other.id, 0, randomBytes(MiB), { hold: true })));
    await sleep(50);
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    void readAll(incoming.stream).catch(() => {});
    const piece = randomBytes(MiB);
    const statuses = new Set<number>();
    const end = Date.now() + 700;
    while (Date.now() < end) {
      statuses.add((await put(r, incoming.id, 0, piece)).status);
      await sleep(50);
    }
    expect([...statuses]).toEqual([429]);
    for (const one of held) one.release();
    await Promise.all(held.map((one) => one.res));
    expect((await put(r, incoming.id, 0, piece)).status).toBe(200);
  });

  it("is ended all the same when a piece has been on its way longer than a piece may take", async () => {
    const bulk = await import("@/lib/nodes/bulk");
    const flight = bulk.bulkTiming.flightMaxMs;
    expect(flight).toBe(6 * 60_000);
    bulk.bulkTiming.flightMaxMs = 500;
    try {
      const r = await runner();
      const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
      const read = readAll(incoming.stream).catch((err: unknown) => err);
      const hung = await streamedPut(r, incoming.id, 0, randomBytes(MiB), { hold: true });
      await sleep(250);
      expect(bulk.transferCount(r.nodeId)).toBe(1);
      await sleep(400);
      expect(bulk.transferCount(r.nodeId)).toBe(0);
      expect(await read).toBeInstanceOf(Error);
      hung.release();
      expect((await hung.res).status).toBe(404);
    } finally {
      bulk.bulkTiming.flightMaxMs = flight;
    }
  });

  it("is not kept open by a piece that is asked for again because its reader does not read", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    // Nobody reads after the first piece.
    const reader = incoming.stream.getReader();
    expect((await put(r, incoming.id, 0, randomBytes(PIECE_BYTES))).status).toBe(200);
    const second = randomBytes(MiB);
    const statuses: number[] = [];
    const end = Date.now() + 700;
    while (Date.now() < end) {
      const status = (await put(r, incoming.id, 1, second)).status;
      statuses.push(status);
      if (status === 404) break;
    }
    expect(statuses[0]).toBe(429);
    expect(statuses.at(-1)).toBe(404);
    // Its reader is told.
    await expect(reader.read()).rejects.toThrow(/ended/);
  });

  it("is kept open by every piece that moves", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    const reader = incoming.stream.getReader();
    for (let i = 0; i < 3; i++) {
      expect((await put(r, incoming.id, i, randomBytes(MiB))).status).toBe(200);
      await reader.read();
      await sleep(250);
    }
    expect((await put(r, incoming.id, 3, randomBytes(MiB))).status).toBe(200);
  });
});

describe("a transfer for an order", () => {
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  let before: typeof transfer.transferTiming;
  beforeEach(() => {
    before = { ...transfer.transferTiming };
    transfer.transferTiming.slotPollMs = 10;
  });
  afterEach(() => {
    Object.assign(transfer.transferTiming, before);
  });

  /** A stream that says whether it was let go of. */
  function watched(data: Uint8Array = randomBytes(3 * MiB)) {
    const seen = { cancelled: false };
    const stream = streamOf(data);
    const reader = stream.getReader();
    const source = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return { source, seen };
  }

  const fill = (r: Runner, count: number) =>
    Array.from({ length: count }, () => transfer.sendToNode(r.nodeId, new Uint8Array([1]), { kind: "user-upload" }));

  it("of a user's upload waits for a free slot", async () => {
    expect(before.userUploadWaitMs).toBe(30_000);
    transfer.transferTiming.userUploadWaitMs = 2_000;
    const r = await runner();
    const held = fill(r, transfer.USER_TRANSFERS_PER_NODE);
    let asked: { transfer: string; size?: number } | null = null;
    const sent = transfer.sendForOrder(r.nodeId, new Uint8Array([7]), { kind: "user-upload" }, async (t) => {
      asked = t;
      return "done";
    });
    await sleep(100);
    expect(asked).toBeNull();
    held[0].close();
    expect(await sent).toBe("done");
    expect(asked).toMatchObject({ size: 1 });
  });

  it("of a user's upload is refused when no slot came free in time, and its source is let go of", async () => {
    transfer.transferTiming.userUploadWaitMs = 150;
    const r = await runner();
    fill(r, transfer.USER_TRANSFERS_PER_NODE);
    const { source, seen } = watched();
    const order = vi.fn();
    const started = Date.now();
    await expect(transfer.sendForOrder(r.nodeId, source, { kind: "user-upload" }, order)).rejects.toThrow(
      /too many transfers/i,
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(order).not.toHaveBeenCalled();
    expect(seen.cancelled).toBe(true);
  });

  it("of a user's upload is refused at once when four wait for a slot of the node already", async () => {
    expect(transfer.UPLOADS_WAITING_PER_NODE).toBe(4);
    transfer.transferTiming.userUploadWaitMs = 5_000;
    const a = await runner("node-a");
    const b = await runner("node-b");
    const held = fill(a, transfer.USER_TRANSFERS_PER_NODE);
    const order = vi.fn(async () => "done");
    const waiting = Array.from({ length: 4 }, () => transfer.sendForOrder(a.nodeId, new Uint8Array([1]), { kind: "user-upload" }, order));
    await sleep(50);
    const { source, seen } = watched();
    const started = Date.now();
    await expect(transfer.sendForOrder(a.nodeId, source, { kind: "user-upload" }, order)).rejects.toThrow(/too many transfers/i);
    expect(Date.now() - started).toBeLessThan(200);
    expect(seen.cancelled).toBe(true);
    // Another node's are its own.
    expect(await transfer.sendForOrder(b.nodeId, new Uint8Array([1]), { kind: "user-upload" }, order)).toBe("done");
    // The panel's own work is not a user's upload.
    expect(await transfer.sendForOrder(a.nodeId, new Uint8Array([1]), { kind: "panel" }, order)).toBe("done");
    // Those that wait go once slots come free; then one may wait again.
    for (const one of held) one.close();
    expect(await Promise.all(waiting)).toEqual(["done", "done", "done", "done"]);
  });

  it("of a user's download is refused at once", async () => {
    const r = await runner();
    const who = { kind: "user-download", userId: "alice", serverId: "s1" } as const;
    transfer.receiveFromNode(r.nodeId, { maxBytes: MiB }, who);
    transfer.receiveFromNode(r.nodeId, { maxBytes: MiB }, { ...who, serverId: "s2" });
    const order = vi.fn();
    const started = Date.now();
    await expect(transfer.receiveForOrder(r.nodeId, { ...who, serverId: "s3" }, { maxBytes: MiB }, order)).rejects.toThrow(
      /try again when a download has finished/,
    );
    expect(Date.now() - started).toBeLessThan(100);
    expect(order).not.toHaveBeenCalled();
  });

  it("of the panel's own work takes a slot kept for it, and waits for one when all are taken", async () => {
    transfer.transferTiming.panelWaitMs = 2_000;
    const r = await runner();
    fill(r, transfer.USER_TRANSFERS_PER_NODE);
    expect(await transfer.sendForOrder(r.nodeId, new Uint8Array([1]), { kind: "panel" }, async () => "first")).toBe("first");
    const held = [0, 1].map(() => transfer.sendToNode(r.nodeId, new Uint8Array([1]), { kind: "panel" }));
    const third = transfer.sendForOrder(r.nodeId, new Uint8Array([1]), { kind: "panel" }, async () => "third");
    await sleep(100);
    held[1].close();
    expect(await third).toBe("third");
  });

  it("is closed once its order is answered", async () => {
    const r = await runner();
    const data = randomBytes(9 * MiB);
    let id = "";
    await transfer.sendForOrder(r.nodeId, streamOf(data), { kind: "user-upload" }, async (t) => {
      id = t.transfer;
      expect(t.size).toBeUndefined();
      expect((await get(r, id, 0)).status).toBe(200);
      expect((await get(r, id, 1)).headers.get(PIECE_LAST_HEADER)).toBe("1");
    });
    expect((await get(r, id, 1)).status).toBe(404);
  });

  it("lets go of its source and is closed when its order fails", async () => {
    const r = await runner();
    // More than one piece: the node fetched the first, the rest is still in the source.
    const { source, seen } = watched(randomBytes(12 * MiB));
    let id = "";
    await expect(
      transfer.sendForOrder(r.nodeId, source, { kind: "user-upload" }, async (t) => {
        id = t.transfer;
        expect((await get(r, id, 0)).status).toBe(200);
        throw new Error("The node's disk is full");
      }),
    ).rejects.toThrow("The node's disk is full");
    expect(seen.cancelled).toBe(true);
    expect((await get(r, id, 1)).status).toBe(404);
  });

  it("hands on what the node sends once its first piece arrived, and closes it when the order is answered", async () => {
    const r = await runner();
    const data = randomBytes(10 * MiB);
    const all = pieces(data);
    let answer!: () => void;
    const answered = new Promise<void>((res) => (answer = res));
    const got = await transfer.receiveForOrder(r.nodeId, { kind: "user-download", userId: "u", serverId: "s" }, { maxBytes: 100 * MiB }, async (t) => {
      void (async () => {
        for (const [i, p] of all.entries()) expect((await put(r, t.transfer, i, p.piece, p.headers)).status).toBe(200);
        answer();
      })();
      await answered;
    });
    expect(sha256Hex(await readAll(got.stream))).toBe(sha256Hex(data));
  });

  it("fails what the node sends when its order fails, after its first piece or before", async () => {
    const r = await runner();
    const who = { kind: "user-download", userId: "u", serverId: "s" } as const;
    const after = await transfer.receiveForOrder(r.nodeId, who, { maxBytes: 100 * MiB }, async (t) => {
      expect((await put(r, t.transfer, 0, randomBytes(MiB))).status).toBe(200);
      throw new Error("The node could not read the rest");
    });
    await expect(readAll(after.stream)).rejects.toThrow("The node could not read the rest");

    let id = "";
    await expect(
      transfer.receiveForOrder(r.nodeId, who, { maxBytes: 100 * MiB }, async (t) => {
        id = t.transfer;
        throw new Error("No such file");
      }),
    ).rejects.toThrow("No such file");
    expect((await put(r, id, 0, randomBytes(1))).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// The runner's side, against the panel's real routes
// ---------------------------------------------------------------------------

type Fault = { method: "GET" | "PUT"; index: number; kind: "before" | "after" | "busy" | "corrupt" | "always" };

/** The runner's way to the routes, with connections that break where a test says. */
function wire(r: Runner, faults: Fault[] = []) {
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, , , , id, index] = url.pathname.split("/");
    const method = (init?.method ?? "GET") as "GET" | "PUT";
    seen.push(`${method} ${index}`);
    const handler = method === "PUT" ? routes.put : routes.get;
    const send = () =>
      handler(new NextRequest(url, init as never), { params: Promise.resolve({ transfer: id, index }) });
    const at = faults.findIndex((f) => f.method === method && f.index === Number(index));
    if (at >= 0) {
      const fault = faults[at];
      if (fault.kind !== "always") faults.splice(at, 1);
      if (fault.kind === "before" || fault.kind === "always") throw new TypeError("fetch failed");
      if (fault.kind === "busy") return new Response(JSON.stringify({ error: "busy" }), { status: 429 });
      const res = await send();
      if (fault.kind === "after") {
        await res.arrayBuffer();
        throw new TypeError("fetch failed: the answer was lost");
      }
      // corrupt: the bytes changed on the way, the checksum header did not
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength) bytes[0] ^= 0xff;
      return new Response(bytes, { status: res.status, headers: res.headers });
    }
    return send();
  };
  const client = new PanelClient("https://panel.example.com", fetcher);
  client.setSession({ nodeId: r.nodeId, token: r.headers.authorization.slice("Bearer ".length) });
  const transfers = new RunnerTransfers(client, { retryMs: [5, 5, 5], busyMs: 5 });
  return { transfers, seen };
}

function streamOf(data: Uint8Array, chunk = 256 * 1024): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= data.byteLength) return controller.close();
      controller.enqueue(data.slice(at, at + chunk));
      at += chunk;
    },
  });
}

let PanelClient: typeof import("@/host/runner/client").PanelClient;
let RunnerTransfers: typeof import("@/host/runner/transfer").RunnerTransfers;
let RUNNER_TRANSFERS_MAX: number;

beforeAll(async () => {
  PanelClient = (await import("@/host/runner/client")).PanelClient;
  const t = await import("@/host/runner/transfer");
  RunnerTransfers = t.RunnerTransfers;
  RUNNER_TRANSFERS_MAX = t.RUNNER_TRANSFERS_MAX;
});

describe("the runner fetching what the panel sends", () => {
  it("gets it whole, fetching one piece again after each cut", async () => {
    const r = await runner();
    const data = randomBytes(20 * MiB + 5);
    const outgoing = transfer.sendToNode(r.nodeId, data);
    const { transfers, seen } = wire(r, [
      { method: "GET", index: 1, kind: "after" },
      { method: "GET", index: 2, kind: "before" },
    ]);
    const { stream, done } = transfers.receive(outgoing.id, { maxBytes: 100 * MiB, size: data.byteLength });
    expect(sha256Hex(await readAll(stream))).toBe(sha256Hex(data));
    expect(await done).toEqual({ bytes: data.byteLength, sha256: b64url(sha256(data)) });
    expect(seen).toEqual(["GET 0", "GET 1", "GET 1", "GET 2", "GET 2"]);
  });

  it("fetches a piece again that did not match its checksum", async () => {
    const r = await runner();
    const data = randomBytes(9 * MiB);
    const outgoing = transfer.sendToNode(r.nodeId, data);
    const { transfers, seen } = wire(r, [{ method: "GET", index: 0, kind: "corrupt" }]);
    const { stream } = transfers.receive(outgoing.id, { maxBytes: 100 * MiB });
    expect(sha256Hex(await readAll(stream))).toBe(sha256Hex(data));
    expect(seen).toEqual(["GET 0", "GET 0", "GET 1"]);
  });

  it("fetches nothing before its reader asks", async () => {
    const r = await runner();
    const outgoing = transfer.sendToNode(r.nodeId, randomBytes(MiB));
    const { transfers, seen } = wire(r);
    transfers.receive(outgoing.id, { maxBytes: MiB });
    await new Promise((res) => setTimeout(res, 20));
    expect(seen).toEqual([]);
  });

  it("gives up at once on a transfer the panel does not have", async () => {
    const r = await runner();
    const { transfers, seen } = wire(r);
    const { stream, done } = transfers.receive("A".repeat(22), { maxBytes: MiB });
    await expect(readAll(stream)).rejects.toThrow(/404/);
    await expect(done).rejects.toThrow();
    expect(seen).toEqual(["GET 0"]);
  });

  it("gives up on a piece after a few tries", async () => {
    const r = await runner();
    const outgoing = transfer.sendToNode(r.nodeId, randomBytes(MiB));
    const { transfers, seen } = wire(r, [{ method: "GET", index: 0, kind: "always" }]);
    const { stream } = transfers.receive(outgoing.id, { maxBytes: MiB });
    await expect(readAll(stream)).rejects.toThrow(/cannot be reached/);
    expect(seen).toEqual(["GET 0", "GET 0", "GET 0", "GET 0"]);
  });

  it("takes no more than it may", async () => {
    const r = await runner();
    const outgoing = transfer.sendToNode(r.nodeId, randomBytes(2 * MiB));
    const { transfers } = wire(r);
    const { stream } = transfers.receive(outgoing.id, { maxBytes: MiB });
    // The limit as a size, never as a raw count of bytes: an upload's hand-over says it.
    await expect(readAll(stream)).rejects.toMatchObject({
      code: "TOO_LARGE",
      message: "The panel sends more than 1 MiB, which is more than may be taken",
      limit: MiB,
    });
  });

  it("takes no more than the size the order named", async () => {
    const r = await runner();
    const outgoing = transfer.sendToNode(r.nodeId, randomBytes(2 * MiB));
    const { transfers } = wire(r);
    const { stream } = transfers.receive(outgoing.id, { maxBytes: 100 * MiB, size: MiB });
    await expect(readAll(stream)).rejects.toThrow();
  });
});

describe("the runner sending to the panel", () => {
  it("gets it there whole, sending one piece again after each cut, and waits out a busy panel", async () => {
    const r = await runner();
    const data = randomBytes(20 * MiB + 9);
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    const read = readAll(incoming.stream);
    const { transfers, seen } = wire(r, [
      { method: "PUT", index: 0, kind: "after" },
      { method: "PUT", index: 1, kind: "busy" },
      { method: "PUT", index: 2, kind: "before" },
    ]);
    const sent = await transfers.send(incoming.id, streamOf(data), { size: data.byteLength, maxBytes: 100 * MiB });
    expect(sent).toEqual({ bytes: data.byteLength, sha256: b64url(sha256(data)) });
    expect(sha256Hex(await read)).toBe(sha256Hex(data));
    expect(await incoming.started).toEqual({ size: data.byteLength });
    expect(seen).toEqual(["PUT 0", "PUT 0", "PUT 1", "PUT 1", "PUT 2", "PUT 2"]);
  });

  it("sends an empty file", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: MiB });
    const read = readAll(incoming.stream);
    const { transfers } = wire(r);
    await transfers.send(incoming.id, streamOf(new Uint8Array(0)), { maxBytes: MiB });
    expect((await read).byteLength).toBe(0);
  });

  it("stops when the panel no longer takes it", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    await incoming.stream.cancel();
    const { transfers, seen } = wire(r);
    await expect(
      transfers.send(incoming.id, streamOf(randomBytes(20 * MiB)), { maxBytes: 100 * MiB }),
    ).rejects.toThrow(/404/);
    expect(seen).toEqual(["PUT 0"]);
  });

  it("refuses to send more than it may", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    void readAll(incoming.stream).catch(() => {});
    const { transfers, seen } = wire(r);
    await expect(
      transfers.send(incoming.id, streamOf(randomBytes(10 * MiB)), { maxBytes: 9 * MiB }),
    ).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(seen).toEqual(["PUT 0"]);
  });

  it("finds out when a file is not the size it said", async () => {
    const r = await runner();
    const incoming = transfer.receiveFromNode(r.nodeId, { maxBytes: 100 * MiB });
    void readAll(incoming.stream).catch(() => {});
    const { transfers } = wire(r);
    await expect(
      transfers.send(incoming.id, streamOf(randomBytes(MiB)), { size: 2 * MiB, maxBytes: 100 * MiB }),
    ).rejects.toThrow(/size/);
  });
});

describe("transfers of a runner", () => {
  it("are at most eight at a time", async () => {
    const r = await runner();
    const { transfers } = wire(r);
    for (let i = 0; i < RUNNER_TRANSFERS_MAX; i++) transfers.receive("A".repeat(22), { maxBytes: MiB });
    expect(() => transfers.receive("A".repeat(22), { maxBytes: MiB })).toThrow(/at once/);
  });
});
