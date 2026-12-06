import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// While a node is there the panel asks it for its version and capacity and
// keeps what it says on the node's record; it is online while it calls.

let mongo: MongoMemoryServer;
let presence: typeof import("@/lib/nodes/presence");
let outbox: typeof import("@/lib/nodes/outbox");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let PanelIdentityModel: typeof import("@/lib/db/models/panel-identity").PanelIdentityModel;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  presence = await import("@/lib/nodes/presence");
  outbox = await import("@/lib/nodes/outbox");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  PanelIdentityModel = (await import("@/lib/db/models/panel-identity")).PanelIdentityModel;
});

afterAll(async () => {
  presence.forgetAll();
  outbox.dropAll();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  presence.forgetAll();
  outbox.dropAll();
  await NodeModel.deleteMany({});
});

describe("a node that is there", () => {
  it("is asked for its version and capacity, and the answers land on its record", async () => {
    const node = await NodeModel.create({ name: "n1", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const nodeId = node._id.toString();

    presence.connected(nodeId);
    let orders: ReturnType<typeof outbox.pendingOrders> = [];
    for (let i = 0; i < 50 && orders.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
      orders = outbox.pendingOrders(nodeId);
    }
    expect(orders).toHaveLength(2);

    const capacity = { memory: { total: 8e9, free: 4e9 }, cores: 4, disk: { data: null, backup: null } };
    const [first, second] = orders.map((o) => ({
      id: o.id,
      type: JSON.parse(Buffer.from(o.sealFor("s1").order, "base64url").toString()).type as string,
    }));
    for (const o of [first, second]) {
      outbox.answerOrder(nodeId, {
        orderId: o.id,
        ok: true,
        result: o.type === "node.version" ? { version: "1.2.3" } : capacity,
      });
    }

    let stored = await NodeModel.findById(nodeId).lean();
    for (let i = 0; i < 50 && !stored?.capacity; i++) {
      await new Promise((r) => setTimeout(r, 10));
      stored = await NodeModel.findById(nodeId).lean();
    }
    expect(stored).toMatchObject({ runnerVersion: "1.2.3", capacity });
    expect(stored?.capacityAt).toBeInstanceOf(Date);
  });

  it("is online while it calls, and offline a minute after it stopped", () => {
    const nodeId = new mongoose.Types.ObjectId().toString();
    expect(presence.isOnline(nodeId)).toBe(false);
    presence.touch(nodeId);
    expect(presence.isOnline(nodeId)).toBe(true);
    expect(presence.isOnline(nodeId, null, Date.now() + 61_000)).toBe(false);
  });
});

describe("a node that called but never connected", () => {
  it("goes offline like one that did, and the orders waiting for it fail", async () => {
    const node = await NodeModel.create({ name: "n1", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const nodeId = node._id.toString();
    // It opened a session (it called) and was gone before its stream opened.
    presence.touch(nodeId);
    const waiting = outbox.sendOrder(nodeId, "containers.pullImage", { image: "itzg/minecraft-server" }, 20 * 60_000);
    waiting.catch(() => {});

    presence.checkOffline(Date.now() + 61_000);
    await expect(Promise.race([waiting, new Promise((r) => setTimeout(() => r("still waiting"), 500))])).rejects.toMatchObject({
      code: "UNREACHABLE",
    });
    expect(outbox.pendingCount(nodeId)).toBe(0);
    expect(presence.isOnline(nodeId)).toBe(false);
  });
});

describe("an installation without nodes", () => {
  it("makes no panel key when a runner route is called", async () => {
    await PanelIdentityModel.deleteMany({});
    (await import("@/lib/nodes/identity")).forgetPanelIdentity();
    const { POST } = await import("@/app/api/runner/session/challenge/route");
    const { NextRequest } = await import("next/server");
    const res = await POST(
      new NextRequest("https://panel.example.com/api/runner/session/challenge", {
        method: "POST",
        body: JSON.stringify({ nodeId: new mongoose.Types.ObjectId().toString(), nonce: "A".repeat(43) }),
      }),
      undefined as never,
    );
    expect(res.status).toBe(403);
    expect(await PanelIdentityModel.countDocuments()).toBe(0);
  });
});
