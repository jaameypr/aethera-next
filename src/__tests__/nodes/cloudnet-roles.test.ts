import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { generateKeyPair } from "@/host/protocol/keys";
import { PROTOCOL } from "@/host/protocol/messages";
import { HttpError } from "@/lib/api/errors";

// Every servers path leaves a CloudNet node alone: no servers order is
// queued for it, no servers work is placed on it or started when it
// connects, its runner cannot use the servers-only runner routes, and its
// settings are not the servers node's. A node from before roles (no `role`
// field, read with .lean()) is a servers node everywhere (H4).

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => ({
      ...real.getLocalHost(),
      system: { capacity: async () => ({ memory: { total: 1, free: 1 }, cores: 1, disk: { data: null, backup: null } }) },
    }),
  };
});

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let outbox: typeof import("@/lib/nodes/outbox");
let presence: typeof import("@/lib/nodes/presence");
let sessions: typeof import("@/lib/nodes/sessions");
let limits: typeof import("@/lib/nodes/limits");
let gateway: typeof import("@/lib/nodes/gateway");
let support: typeof import("@/lib/nodes/runner-support");
let updates: typeof import("@/lib/nodes/node-update.service");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const routes = {} as Record<"events" | "report" | "stream" | "bulkPut" | "bulkGet" | "heartbeat", Handler>;

const admin = new mongoose.Types.ObjectId();
const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"a".repeat(64)}`;
const imageBefore = process.env.AETHERA_RUNNER_IMAGE;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  outbox = await import("@/lib/nodes/outbox");
  presence = await import("@/lib/nodes/presence");
  sessions = await import("@/lib/nodes/sessions");
  limits = await import("@/lib/nodes/limits");
  gateway = await import("@/lib/nodes/gateway");
  support = await import("@/lib/nodes/runner-support");
  updates = await import("@/lib/nodes/node-update.service");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  await NodeModel.syncIndexes();
  routes.events = (await import("@/app/api/runner/events/route")).POST as Handler;
  routes.report = (await import("@/app/api/runner/report/route")).POST as Handler;
  routes.stream = (await import("@/app/api/runner/stream/route")).POST as Handler;
  routes.heartbeat = (await import("@/app/api/runner/heartbeat/route")).POST as Handler;
  const bulk = await import("@/app/api/runner/bulk/[transfer]/[index]/route");
  routes.bulkPut = bulk.PUT as unknown as Handler;
  routes.bulkGet = bulk.GET as unknown as Handler;
});

afterAll(async () => {
  if (imageBefore === undefined) delete process.env.AETHERA_RUNNER_IMAGE;
  else process.env.AETHERA_RUNNER_IMAGE = imageBefore;
  outbox.dropAll();
  presence.forgetAll();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  outbox.dropAll();
  presence.forgetAll();
  support.forgetRunners();
  sessions.resetSessions();
  limits.resetRateLimits();
});

afterEach(() => {
  outbox.dropAll();
  presence.forgetAll();
});

/** An active node: a CloudNet one, a servers one, or one from before roles (inserted with no role field). */
async function node(kind: "cloudnet" | "servers" | "legacy", name: string = kind, extra: Record<string, unknown> = {}) {
  const key = generateKeyPair();
  const fields = {
    name,
    state: "active" as const,
    publicKey: key.publicKey,
    createdBy: admin,
    createdAt: new Date(),
    allowedProjects: null,
    runnerVersion: "1.2.3",
    runnerProtocol: PROTOCOL,
    ...extra,
  };
  if (kind === "legacy") {
    const { insertedId } = await NodeModel.collection.insertOne(fields);
    return { id: insertedId.toString(), key };
  }
  const made = await NodeModel.create({
    ...fields,
    ...(kind === "cloudnet" ? { role: "cloudnet" as const, network: new mongoose.Types.ObjectId() } : {}),
  });
  return { id: made._id.toString(), key };
}

/** The node as the panel sees it while its runner calls. */
function seen(id: string) {
  presence.touch(id);
}

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}

describe("sendOrder", () => {
  it("refuses a servers order to a CloudNet node with WRONG_ROLE, and queues nothing", async () => {
    const cn = await node("cloudnet");
    const given = vi.fn();
    outbox.subscribe(cn.id, given);
    const refused = outbox.sendOrder(cn.id, "containers.list", {});
    await expect(refused).rejects.toMatchObject({ name: "OrderError", code: "WRONG_ROLE" });
    await expect(refused).rejects.toThrow("This is a cloudnet node: it does not take containers.list");
    for (const type of ["containers.deploy", "node.update", "node.autonomy", "files.read", "firewall.status", "routing.status"] as const) {
      expect(await code(outbox.sendOrder(cn.id, type, {}))).toBe("WRONG_ROLE");
    }
    expect(outbox.pendingCount(cn.id)).toBe(0);
    expect(outbox.pendingOrders(cn.id)).toEqual([]);
    expect(given).not.toHaveBeenCalled();
  });

  it("refuses a CloudNet order to a servers node, and to one from before roles", async () => {
    const servers = await node("servers");
    const legacy = await node("legacy");
    for (const id of [servers.id, legacy.id]) {
      const given = vi.fn();
      outbox.subscribe(id, given);
      expect(await code(outbox.sendOrder(id, "cloudnet.rest", { method: "GET", path: "/api/v3/node", query: {} }))).toBe(
        "WRONG_ROLE",
      );
      expect(await code(outbox.sendOrder(id, "cloudnet.openPort", { port: 25570, proto: "tcp" }))).toBe("WRONG_ROLE");
      expect(outbox.pendingCount(id)).toBe(0);
      expect(given).not.toHaveBeenCalled();
    }
  });

  it("queues the orders of the node's own role and the shared ones", async () => {
    const cn = await node("cloudnet");
    const legacy = await node("legacy");
    const given = vi.fn();
    outbox.subscribe(cn.id, given);
    void outbox.sendOrder(cn.id, "node.version", {}).catch(() => {});
    void outbox.sendOrder(cn.id, "cloudnet.ports", {}).catch(() => {});
    void outbox.sendOrder(legacy.id, "containers.list", {}).catch(() => {});
    await vi.waitFor(() => expect(outbox.pendingCount(cn.id)).toBe(2));
    await vi.waitFor(() => expect(outbox.pendingCount(legacy.id)).toBe(1));
    expect(given).toHaveBeenCalledTimes(2);
  });
});

describe("placing servers and the work for online nodes", () => {
  it("leaves out an online CloudNet node, and keeps a servers node from before roles (H4)", async () => {
    const cn = await node("cloudnet", "lobby");
    const legacy = await node("legacy", "old");
    const servers = await node("servers", "new");
    for (const id of [cn.id, legacy.id, servers.id]) seen(id);
    expect(presence.isOnline(cn.id)).toBe(true);

    expect((await nodes.listNodeIdsOnline()).sort()).toEqual([legacy.id, servers.id].sort());
    const hosts = await nodes.hostsOpenTo("any-project");
    expect(hosts.map((h) => h.id)).not.toContain(cn.id);
    expect(hosts.map((h) => h.id)).toEqual(expect.arrayContaining([legacy.id, servers.id]));

    await expect(nodes.placementFor("any-project", cn.id)).rejects.toThrow("No such node");
    await expect(nodes.placementFor("any-project", cn.id, { mustBeOnline: false })).rejects.toThrow("No such node");
    await expect(nodes.placementFor("any-project", legacy.id)).resolves.toBe(legacy.id);
    await expect(nodes.placementFor("any-project", servers.id)).resolves.toBe(servers.id);
  });

  it("knows a servers node, and one from before roles, as servers nodes, and no other", async () => {
    const servers = await node("servers");
    const legacy = await node("legacy");
    const cn = await node("cloudnet");
    const other = await node("legacy", "odd", { role: "other" });
    expect(await nodes.isServersNode(servers.id)).toBe(true);
    expect(await nodes.isServersNode(legacy.id)).toBe(true);
    expect(await nodes.isServersNode(cn.id)).toBe(false);
    expect(await nodes.isServersNode(other.id)).toBe(false);
    expect(await nodes.isServersNode("nope")).toBe(false);
  });

  it("fails closed for a role it does not know: such a node gets no servers work (M4)", async () => {
    // A value no panel writes (a later role, a stray migration), inserted raw.
    const other = await node("legacy", "odd", { role: "other" });
    seen(other.id);
    expect(await nodes.listNodeIdsOnline()).not.toContain(other.id);
    expect((await nodes.hostsOpenTo("any-project")).map((h) => h.id)).not.toContain(other.id);
    await expect(nodes.placementFor("any-project", other.id)).rejects.toThrow("No such node");
    const empty = await import("@/lib/services/host-empty.service");
    await expect(empty.startHostEmptying(other.id, "local", admin.toString())).rejects.toThrow(
      "The host to empty is not a host",
    );
    await expect(nodes.updateNode(other.id, { address: "mc.example.com" }, admin.toString())).rejects.toMatchObject({
      statusCode: 409,
      code: "WRONG_ROLE",
    });
    process.env.AETHERA_RUNNER_IMAGE = IMAGE;
    await NodeModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(other.id) }, { $set: { runnerVersion: "0.9.0" } });
    const all = await updates.startAllRunnerUpdates(admin.toString());
    expect([...all.started, ...all.skipped.map((s) => s.nodeId)]).not.toContain(other.id);
  });
});

describe("a runner that connects", () => {
  it("calls only the hooks registered for the node's role", async () => {
    const servers = vi.fn();
    const cloudnet = vi.fn();
    const both = vi.fn();
    const stop = [
      presence.onNodeConnected(servers),
      presence.onNodeConnected(cloudnet, { roles: ["cloudnet"] }),
      presence.onNodeConnected(both, { roles: ["servers", "cloudnet"] }),
    ];
    try {
      const cn = await node("cloudnet");
      const legacy = await node("legacy");
      presence.freshSession(cn.id);
      presence.connected(cn.id, "cloudnet");
      presence.freshSession(legacy.id);
      presence.connected(legacy.id, "servers");
      await vi.waitFor(() => expect(both).toHaveBeenCalledTimes(2));
      expect(servers.mock.calls).toEqual([[legacy.id]]);
      expect(cloudnet.mock.calls).toEqual([[cn.id]]);
    } finally {
      for (const s of stop) s();
    }
  });

  it("keeps the CloudNet version its runner says (L16)", async () => {
    const cn = await node("cloudnet");
    presence.freshSession(cn.id);
    presence.connected(cn.id, "cloudnet");
    await vi.waitFor(() => expect(outbox.pendingCount(cn.id)).toBe(2));
    for (const order of outbox.pendingOrders(cn.id)) {
      const type = outbox.waitingOrderType(cn.id, order.id);
      const result =
        type === "node.version"
          ? { version: "1.2.3", protocol: PROTOCOL, cloudnetVersion: "4.0.0-RC17" }
          : { memory: { total: 8e9, free: 4e9 }, cores: 2, disk: { data: { total: 1e10, free: 5e9 }, backup: null } };
      expect(outbox.answerOrder(cn.id, { orderId: order.id, ok: true, result })).toBe("taken");
    }
    await vi.waitFor(async () =>
      expect((await NodeModel.findById(cn.id).lean())?.cloudnetVersion).toBe("4.0.0-RC17"),
    );
  });
});

describe("the runner's support and its update", () => {
  it("is current for a CloudNet runner of the panel's version, an update otherwise; the protocol rules stay", () => {
    const panel = { version: "1.4.0", image: IMAGE };
    expect(support.runnerSupport({ version: "1.4.0", protocol: PROTOCOL, role: "cloudnet" }, panel)).toBe("current");
    expect(support.runnerSupport({ version: "1.3.9", protocol: PROTOCOL, role: "cloudnet" }, panel)).toBe("update");
    expect(support.runnerSupport({ version: "1.2.0", protocol: PROTOCOL, role: "cloudnet" }, panel)).toBe("update");
    expect(support.runnerSupport({ version: "1.4.0", protocol: 1, role: "cloudnet" }, panel)).toBe("too-old");
    expect(support.runnerSupport({ version: "1.4.0", protocol: PROTOCOL + 1, role: "cloudnet" }, panel)).toBe("too-new");
    // A servers runner is ranked by its release line as before.
    expect(support.runnerSupport({ version: "1.2.0", protocol: PROTOCOL }, panel)).toBe("too-old");
  });

  it("is newer, and goes on being served, when the runner's version is above the panel's and the panel knows its protocol", () => {
    const panel = { version: "1.4.0", image: IMAGE };
    for (const version of ["1.4.1", "1.5.0-rc.1", "2.0.0"]) {
      expect(support.runnerSupport({ version, protocol: PROTOCOL, role: "cloudnet" }, panel), version).toBe("newer");
    }
    expect(support.isServed("newer")).toBe(true);
    expect(support.runnerSupport({ version: "1.4.0-rc.1", protocol: PROTOCOL, role: "cloudnet" }, panel)).toBe("update");
    // Not to be told: a panel build that does not know its version, a runner without a readable one.
    expect(support.runnerSupport({ version: "1.4.0", protocol: PROTOCOL, role: "cloudnet" }, { version: "0.0.0", image: null })).toBe("update");
    expect(support.runnerSupport({ version: null, protocol: PROTOCOL, role: "cloudnet" }, panel)).toBe("update");
  });

  it("reads the role from the record: a CloudNet node updates itself, and one from before roles does", async () => {
    const cn = await node("cloudnet");
    const legacy = await node("legacy");
    const cnDoc = (await NodeModel.findById(cn.id).lean())!;
    const legacyDoc = (await NodeModel.findById(legacy.id).lean())!;
    expect(updates.updatesItself(cnDoc)).toBe(true);
    expect(updates.updatesItself(legacyDoc)).toBe(true);
  });
});

describe("the servers-only runner routes", () => {
  let ip = 0;
  const call = async (handler: Handler, nodeId: string, token: string, init: RequestInit = {}, params = {}) =>
    handler(
      new NextRequest("https://panel.example.com/api/runner/x", {
        method: "POST",
        ...init,
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `10.2.0.${(ip++ % 250) + 1}`,
          authorization: `Bearer ${token}`,
          "x-aethera-node": nodeId,
          ...(init.headers as Record<string, string> | undefined),
        },
      } as never),
      { params: Promise.resolve(params) },
    );

  it("answer a CloudNet runner 403 before they read its body", async () => {
    const cn = await node("cloudnet");
    const { token } = sessions.openSession(cn.id, cn.key.publicKey, "n".repeat(43));
    // A body none of them would take: the refusal comes first.
    const junk = { body: "{not json" };
    for (const [handler, init, params] of [
      [routes.events, junk, {}],
      [routes.report, junk, {}],
      [routes.stream, junk, {}],
    ] as const) {
      const res = await call(handler, cn.id, token, init, params);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Not a servers node" });
    }
    // The routes every runner calls stay open to it.
    expect((await call(routes.heartbeat, cn.id, token, { body: "{}" })).status).toBe(200);
  });

  it("are not those of a transfer's pieces: a CloudNet runner gets and sends those of its own node, and no other's", async () => {
    const mine = await node("cloudnet", "mine");
    const other = await node("cloudnet", "other");
    const { openDownload, openUpload, forgetBulk } = await import("@/lib/nodes/bulk");
    const { b64url, sha256 } = await import("@/host/protocol/codec");
    const { PIECE_HASH_HEADER } = await import("@/host/protocol/messages");
    const bytes = new TextEncoder().encode("motd=hello");
    const taken: string[] = [];
    const up = { pieces: 1, onPiece: async (_: number, piece: Uint8Array) => void taken.push(new TextDecoder().decode(piece)) };
    const down = { pieces: 1, piece: async () => bytes };
    const { token } = sessions.openSession(mine.id, mine.key.publicKey, "n".repeat(43));
    const put = (transfer: string) =>
      call(
        routes.bulkPut,
        mine.id,
        token,
        {
          method: "PUT",
          body: bytes,
          headers: { "content-length": String(bytes.byteLength), [PIECE_HASH_HEADER]: b64url(sha256(bytes)) },
        },
        { transfer, index: "0" },
      );
    const get = (transfer: string) => call(routes.bulkGet, mine.id, token, { method: "GET" }, { transfer, index: "0" });
    try {
      expect((await put(openUpload(mine.id, up))).status).toBe(200);
      expect(taken).toEqual(["motd=hello"]);
      const got = await get(openDownload(mine.id, down));
      expect(got.status).toBe(200);
      expect(await got.text()).toBe("motd=hello");

      expect((await put(openUpload(other.id, up))).status).toBe(404);
      expect((await get(openDownload(other.id, down))).status).toBe(404);
      expect(taken).toHaveLength(1);
    } finally {
      forgetBulk();
    }
  });

  it("let a servers runner from before roles through", async () => {
    const legacy = await node("legacy");
    const { token } = sessions.openSession(legacy.id, legacy.key.publicKey, "n".repeat(43));
    const res = await call(routes.events, legacy.id, token, { body: JSON.stringify({ events: [] }) });
    expect(res.status).not.toBe(403);
  });

  it("know the caller's role from the record", async () => {
    const cn = await node("cloudnet");
    const legacy = await node("legacy");
    for (const [n, role] of [
      [cn, "cloudnet"],
      [legacy, "servers"],
    ] as const) {
      const { token } = sessions.openSession(n.id, n.key.publicKey, "n".repeat(43));
      const req = new NextRequest("https://panel.example.com/api/runner/heartbeat", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-aethera-node": n.id },
      });
      expect((await gateway.authenticateRunner(req)).role).toBe(role);
    }
  });
});

describe("a CloudNet node's settings and its removal", () => {
  it("are not a servers node's: no address, projects or domain (409)", async () => {
    const cn = await node("cloudnet");
    const refused = nodes.updateNode(cn.id, { address: "mc.example.com" }, admin.toString());
    await expect(refused).rejects.toMatchObject({ statusCode: 409, message: "Only a servers node has these settings" });
    await expect(nodes.updateNode(cn.id, { playersDomain: "x.example.com" }, admin.toString())).rejects.toMatchObject({
      statusCode: 409,
    });
    const doc = await NodeModel.findById(cn.id).lean();
    expect(doc?.address).toBeUndefined();
    expect(doc?.playersDomain).toBeUndefined();
  });

  it("asks before the backups of its static services are left on it, and settles what it was at", async () => {
    const { NetworkBackupModel } = await import("@/lib/db/models/network-backup");
    const cn = await node("cloudnet");
    const record = { network: new mongoose.Types.ObjectId(), service: "Survival-1", node: cn.id, createdBy: admin };
    const restore = { state: "running" as const, at: new Date(), by: admin };
    const [kept, making] = await NetworkBackupModel.create([{ ...record, state: "ready", restore }, { ...record, state: "creating" }]);
    expect(await nodes.leftOnNode(cn.id)).toMatchObject({ servers: 0, backups: 1 });
    await expect(nodes.removeNode(cn.id, admin.toString(), { leaveData: false })).rejects.toMatchObject({ code: "NODE_NOT_EMPTY" });
    const states = async () => [(await NetworkBackupModel.findById(kept._id))?.restore?.state, (await NetworkBackupModel.findById(making._id))?.state];
    expect(await states()).toEqual(["running", "creating"]);
    await nodes.revokeNode(cn.id, admin.toString());
    expect(await states()).toEqual(["unknown", "failed"]);
    // One revoked before this was done at a revoke.
    await NetworkBackupModel.updateOne({ _id: making._id }, { $set: { state: "creating" } });
    expect(await nodes.removeNode(cn.id, admin.toString(), { leaveData: true })).toMatchObject({ backups: 1 });
    expect(await states()).toEqual(["unknown", "failed"]);
  });

  it("gives a CloudNet node its own uninstall commands, not the servers ones", async () => {
    process.env.APP_PUBLIC_URL = "https://panel.example.com";
    try {
      const cn = await node("cloudnet");
      expect(await nodes.removeNode(cn.id, admin.toString(), { leaveData: false })).toMatchObject({
        uninstall: "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --role cloudnet --uninstall",
        purge: "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --role cloudnet --uninstall --purge",
      });
      const servers = await node("legacy");
      expect((await nodes.removeNode(servers.id, admin.toString(), { leaveData: false })).uninstall).toContain(
        "--uninstall",
      );
    } finally {
      delete process.env.APP_PUBLIC_URL;
    }
  });
});

describe("a CloudNet node as a host for servers", () => {
  it("refuses every host call with WRONG_ROLE, and queues nothing", async () => {
    const cn = await node("cloudnet");
    seen(cn.id);
    const { hostFor } = await import("@/lib/hosts");
    const given = vi.fn();
    outbox.subscribe(cn.id, given);
    const refused = hostFor({ host: cn.id }).containers.list();
    await expect(refused).rejects.toMatchObject({ name: "HostError", code: "WRONG_ROLE" });
    expect(outbox.pendingCount(cn.id)).toBe(0);
    expect(given).not.toHaveBeenCalled();
  });

  it("is neither emptied nor a target of emptying", async () => {
    const cn = await node("cloudnet");
    const servers = await node("servers");
    const empty = await import("@/lib/services/host-empty.service");
    await expect(empty.startHostEmptying(cn.id, "local", admin.toString())).rejects.toThrow(
      "The host to empty is not a host",
    );
    await expect(empty.startHostEmptying(servers.id, cn.id, admin.toString())).rejects.toThrow(
      "The target is not a host",
    );
    await expect(empty.stopHostEmptying(cn.id)).rejects.toThrow("The host is not a host");
  });
});

describe("a node's answer with a CloudNet code", () => {
  it("comes back from a remote host as a HostError of that code, OPEN_OUTSIDE_PANEL too", async () => {
    const servers = await node("servers");
    seen(servers.id);
    const { hostFor } = await import("@/lib/hosts");
    for (const code of [
      "PATH_REFUSED",
      "RESERVED_PORT",
      "FIXED_PORT",
      "NOT_OPENED",
      "TOO_MANY_PORTS",
      "OPEN_OUTSIDE_PANEL",
      "FIREWALL_NOT_OURS",
      "HELPER_UNREACHABLE",
      "CLOUDNET_UNREACHABLE",
      "REST_AUTH_FAILED",
      "RANGE_TAKEN",
    ]) {
      const call = hostFor({ host: servers.id }).containers.list();
      await vi.waitFor(() => expect(outbox.pendingCount(servers.id)).toBe(1));
      const [order] = outbox.pendingOrders(servers.id);
      expect(outbox.answerOrder(servers.id, { orderId: order.id, ok: false, error: { code, message: `refused: ${code}` } })).toBe(
        "taken",
      );
      await expect(call).rejects.toMatchObject({ name: "HostError", code, message: `refused: ${code}` });
    }
  });
});

describe("the new codes as HTTP statuses (M5)", () => {
  it("map the request's own faults to 400 and the node's state to 409", async () => {
    const { errorResponse } = await import("@/lib/api/errors");
    const { HostError } = await import("@/host/errors");
    const status = (code: string) => errorResponse(new HostError(code as never, "x")).status;
    expect(status("PATH_REFUSED")).toBe(400);
    expect(status("RESERVED_PORT")).toBe(400);
    for (const code of [
      "WRONG_ROLE",
      "FIXED_PORT",
      "NOT_OPENED",
      "TOO_MANY_PORTS",
      "OPEN_OUTSIDE_PANEL",
      "FIREWALL_NOT_OURS",
      "HELPER_UNREACHABLE",
      "CLOUDNET_UNREACHABLE",
      "REST_AUTH_FAILED",
      "RANGE_TAKEN",
    ]) {
      expect([code, status(code)]).toEqual([code, 409]);
    }
    expect(status("HOST_UNREACHABLE")).toBe(503);
  });
});
