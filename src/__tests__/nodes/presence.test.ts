import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// While a node is there the panel asks it for its version, its capacity and
// whether it hardens its servers' containers, and keeps what it says on the
// node's record; it is online while it calls.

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
  /** The orders the panel sends a node that connected, with their types, once all are there. */
  async function ordersOf(nodeId: string, count: number) {
    let orders: ReturnType<typeof outbox.pendingOrders> = [];
    for (let i = 0; i < 50 && orders.length < count; i++) {
      await new Promise((r) => setTimeout(r, 10));
      orders = outbox.pendingOrders(nodeId);
    }
    return orders.map((o) => ({
      id: o.id,
      type: JSON.parse(Buffer.from(o.sealFor("s1").order, "base64url").toString()).type as string,
    }));
  }

  async function storedWhen(nodeId: string, done: (node: Record<string, unknown> | null) => boolean) {
    let stored = (await NodeModel.findById(nodeId).lean()) as Record<string, unknown> | null;
    for (let i = 0; i < 50 && !done(stored); i++) {
      await new Promise((r) => setTimeout(r, 10));
      stored = (await NodeModel.findById(nodeId).lean()) as Record<string, unknown> | null;
    }
    return stored;
  }

  const capacity = { memory: { total: 8e9, free: 4e9 }, cores: 4, disk: { data: null, backup: null } };

  it("is asked for its version, its capacity and whether it hardens, and the answers land on its record", async () => {
    const node = await NodeModel.create({ name: "n1", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const nodeId = node._id.toString();

    presence.connected(nodeId);
    const orders = await ordersOf(nodeId, 3);
    expect(orders.map((o) => o.type).sort()).toEqual(["node.capacity", "node.hardening", "node.version"]);

    for (const o of orders) {
      outbox.answerOrder(nodeId, {
        orderId: o.id,
        ok: true,
        result: o.type === "node.version" ? { version: "1.2.3" } : o.type === "node.hardening" ? { on: true } : capacity,
      });
    }

    const stored = await storedWhen(nodeId, (n) => !!n?.capacity);
    expect(stored).toMatchObject({ runnerVersion: "1.2.3", capacity, serverHardening: true });
    expect(stored?.capacityAt).toBeInstanceOf(Date);
  });

  it("forgets whether it hardens when its runner does not know the order (a runner from before)", async () => {
    const node = await NodeModel.create({
      name: "n2",
      state: "active",
      createdBy: new mongoose.Types.ObjectId(),
      serverHardening: false,
    });
    const nodeId = node._id.toString();

    presence.connected(nodeId);
    for (const o of await ordersOf(nodeId, 3)) {
      if (o.type === "node.hardening") {
        outbox.answerOrder(nodeId, {
          orderId: o.id,
          ok: false,
          error: { code: "UNKNOWN_ORDER", message: 'This runner does not take the order "node.hardening"' },
        });
      } else {
        outbox.answerOrder(nodeId, { orderId: o.id, ok: true, result: o.type === "node.version" ? { version: "1.2.3" } : capacity });
      }
    }

    const stored = await storedWhen(nodeId, (n) => !!n?.capacity && n.serverHardening === undefined);
    expect(stored?.runnerVersion).toBe("1.2.3");
    expect(stored).not.toHaveProperty("serverHardening");
  });

  it("does not ask a CloudNet node whether it hardens: a servers order its runner refuses", async () => {
    const node = await NodeModel.create({
      name: "lobby",
      state: "active",
      role: "cloudnet",
      network: new mongoose.Types.ObjectId(),
      createdBy: new mongoose.Types.ObjectId(),
    });
    const nodeId = node._id.toString();

    presence.connected(nodeId, "cloudnet");
    const orders = await ordersOf(nodeId, 2);
    // Time for a third order, which never comes.
    await new Promise((r) => setTimeout(r, 100));
    expect(outbox.pendingOrders(nodeId)).toHaveLength(2);
    expect(orders.map((o) => o.type).sort()).toEqual(["node.capacity", "node.version"]);
    for (const o of orders) {
      outbox.answerOrder(nodeId, { orderId: o.id, ok: true, result: o.type === "node.version" ? { version: "1.2.3" } : capacity });
    }
    const stored = await storedWhen(nodeId, (n) => !!n?.capacity);
    expect(stored?.runnerVersion).toBe("1.2.3");
    expect(stored).not.toHaveProperty("serverHardening");
  });

  it("is online while it calls, and offline a minute after it stopped", () => {
    const nodeId = new mongoose.Types.ObjectId().toString();
    expect(presence.isOnline(nodeId)).toBe(false);
    presence.touch(nodeId);
    expect(presence.isOnline(nodeId)).toBe(true);
    expect(presence.isOnline(nodeId, null, Date.now() + 61_000)).toBe(false);
  });
});

describe("a server's folder made ready by a runner of before (protocol 4)", () => {
  // Its serverDir.ensure answers nothing (null): it moved nothing aside, as
  // one of protocol 5 says it in so many words. Taken through the outbox as
  // the panel takes every answer.
  it.each([null, undefined])("is answered with %s, and read as nothing moved aside", async (result) => {
    const node = await NodeModel.create({ name: "old", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const nodeId = node._id.toString();
    const { noteRunner, forgetRunner } = await import("@/lib/nodes/runner-support");
    noteRunner(nodeId, { version: "1.3.0", protocol: 4 });
    try {
      const answered = outbox.sendOrder(nodeId, "serverDir.ensure", { server: { projectKey: "p", identifier: "mc" } });
      let orders: ReturnType<typeof outbox.pendingOrders> = [];
      for (let i = 0; i < 50 && orders.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
        orders = outbox.pendingOrders(nodeId);
      }
      expect(orders).toHaveLength(1);

      expect(outbox.answerOrder(nodeId, { orderId: orders[0].id, ok: true, result })).toBe("taken");
      await expect(answered).resolves.toEqual({ movedAside: null });
    } finally {
      forgetRunner(nodeId);
    }
  });

  it("refuses an answer that names no folder it moved aside", async () => {
    const node = await NodeModel.create({ name: "odd", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const nodeId = node._id.toString();
    const answered = outbox.sendOrder(nodeId, "serverDir.ensure", { server: { projectKey: "p", identifier: "mc" } });
    let orders: ReturnType<typeof outbox.pendingOrders> = [];
    for (let i = 0; i < 50 && orders.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
      orders = outbox.pendingOrders(nodeId);
    }

    expect(outbox.answerOrder(nodeId, { orderId: orders[0].id, ok: true, result: { movedAside: "../elsewhere" } })).toBe("malformed");
    await expect(answered).rejects.toMatchObject({ code: "MALFORMED_ANSWER" });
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
