import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { orderTimeoutMs } from "@/host/protocol/messages";
import { HELPER_ASK_MAX_MS, HELPER_SEND_MIN_MS } from "@/host/cloudnet/helper-client";
import { HOST_METRICS_MAX_MS } from "@/host/cloudnet/metrics";
import { RELAY_CALL_MAX_MS } from "@/host/cloudnet/rest";
import type { PortList } from "@/host/protocol/cloudnet";
import type { NodeClusterState, NodeState } from "@/lib/db/models/node";

// The panel's side of a CloudNet node: its ports, CloudNet's restart, and
// the REST relay. Only for an active, online CloudNet node; the panel
// refuses its own reserved ports before it asks; every port opened or
// closed, and every restart, is in the audit log twice: asked for, before
// the order is given, and with its outcome (done, refused, or not known).

const sent = vi.hoisted(() => ({ fn: null as null | ((nodeId: string, type: string, args: unknown, timeoutMs?: number) => Promise<unknown>) }));
const online = vi.hoisted(() => ({ value: true }));

vi.mock("@/lib/nodes/outbox", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/outbox")>();
  return {
    ...real,
    sendOrder: vi.fn((nodeId: string, type: string, args: unknown, timeoutMs?: number) =>
      sent.fn ? sent.fn(nodeId, type, args, timeoutMs) : Promise.reject(new Error("no order expected")),
    ),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: vi.fn(() => online.value) };
});

let mongo: MongoMemoryServer;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let outbox: typeof import("@/lib/nodes/outbox");
let service: typeof import("@/lib/nodes/cloudnet.service");
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let createUser: typeof import("@/lib/services/user.service").createUser;
let OrderError: typeof import("@/lib/nodes/outbox").OrderError;

const LIST: PortList = {
  opened: [{ port: 25570, proto: "tcp" }],
  fixed: [
    { port: 22, proto: "tcp", reason: "ssh" },
    { port: 25565, proto: "tcp", reason: "proxy" },
  ],
};

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  outbox = await import("@/lib/nodes/outbox");
  OrderError = outbox.OrderError;
  service = await import("@/lib/nodes/cloudnet.service");
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  createUser = (await import("@/lib/services/user.service")).createUser;
  await NodeModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  await UserModel.deleteMany({});
  vi.mocked(outbox.sendOrder).mockClear();
  sent.fn = null;
  online.value = true;
  service.forgetHelperLocks();
});

const admin = new mongoose.Types.ObjectId().toString();

async function cloudnetNode(name = "lobby", state: NodeState = "active") {
  const made = await NodeModel.create({
    name,
    state,
    role: "cloudnet",
    network: new mongoose.Types.ObjectId(),
    createdBy: admin,
  });
  return made._id.toString();
}

/** A node from before roles: no role field (H4). */
async function legacyNode(name = "old") {
  const { insertedId } = await NodeModel.collection.insertOne({
    name,
    state: "active",
    createdBy: new mongoose.Types.ObjectId(admin),
    createdAt: new Date(),
    allowedProjects: null,
  });
  return insertedId.toString();
}

const audits = () => ProjectLogModel.find({ projectKey: "_nodes" }).sort({ _id: 1 }).lean();
/** The audit entries as [action, details], the outcome's link to its request left out. */
const trail = async () =>
  (await audits()).map((a) => {
    const { request, ...details } = a.details as Record<string, unknown>;
    return [a.action, details, request === undefined ? null : "request"];
  });
/** The entries of one change: asked for, then its outcome, which names the first. */
async function expectTrail(action: string, details: Record<string, unknown>, outcome: Record<string, unknown>) {
  const logged = await audits();
  expect(logged.map((a) => [a.action, a.details])).toEqual([
    [action, { ...details, result: "requested" }],
    [action, { ...details, ...outcome, request: logged[0]._id.toString() }],
  ]);
}
const LINE_MAX = 4;
const lineSize = (id: string) => globalThis.aetheraCloudnetHelperLines?.get(id)?.size ?? 0;
const types = () => vi.mocked(outbox.sendOrder).mock.calls.map((c) => c[1]);

async function caught(p: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await p;
  } catch (err) {
    return err as Record<string, unknown>;
  }
  throw new Error("expected a failure");
}

let n = 0;
async function headersFor(permissions: { name: string; allow: boolean }[]) {
  const { user } = await createUser({
    username: `tester${++n}`,
    email: `tester${n}@test.com`,
    password: "password123",
    roles: [],
    permissions,
  });
  const { token } = await signAccessToken(user._id.toString(), []);
  return { cookie: `access_token=${token}`, "content-type": "application/json" };
}
const MANAGER = [{ name: "nodes.manage", allow: true }];
const OTHER_ADMIN = [
  { name: "admin.users", allow: true },
  { name: "admin.system", allow: true },
];
function req(path: string, method: string, headers: Record<string, string>, body?: unknown) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const ctx = (params: Record<string, string>) => ({ params: Promise.resolve(params) }) as never;

describe("opening and closing a port", () => {
  it("opens it, answers the node's list, and audits it asked for, then done, with the node and the port", async () => {
    const id = await cloudnetNode();
    let loggedWhenSent = -1;
    sent.fn = async () => {
      loggedWhenSent = (await audits()).length;
      return LIST;
    };
    expect(await service.openNodePort(id, { port: 25570, proto: "tcp" }, admin)).toEqual(LIST);
    expect(vi.mocked(outbox.sendOrder).mock.calls).toEqual([
      [id, "cloudnet.openPort", { port: 25570, proto: "tcp" }, orderTimeoutMs("cloudnet.openPort", {})],
    ]);
    // The request is in the log before the order is given.
    expect(loggedWhenSent).toBe(1);
    await expectTrail("NODE_PORT_OPENED", { nodeId: id, nodeName: "lobby", port: 25570, proto: "tcp" }, {});
    expect((await audits()).map((a) => String(a.actor))).toEqual([admin, admin]);
  });

  it("closes it and audits that", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => ({ ...LIST, opened: [] });
    expect((await service.closeNodePort(id, { port: 25570, proto: "tcp" }, admin)).opened).toEqual([]);
    expect(types()).toEqual(["cloudnet.closePort"]);
    await expectTrail("NODE_PORT_CLOSED", { nodeId: id, nodeName: "lobby", port: 25570, proto: "tcp" }, {});
  });

  it("keeps the request in the log when the outcome cannot be written, and still answers (S-M1)", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => LIST;
    const create = ProjectLogModel.create.bind(ProjectLogModel);
    let writes = 0;
    const spy = vi.spyOn(ProjectLogModel, "create").mockImplementation((async (doc: unknown) => {
      if (++writes === 2) throw new Error("The database went away");
      return create(doc as never);
    }) as never);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await service.openNodePort(id, { port: 25570, proto: "tcp" }, admin)).toEqual(LIST);
      expect(writes).toBe(2);
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
    expect(await trail()).toEqual([
      ["NODE_PORT_OPENED", { nodeId: id, nodeName: "lobby", port: 25570, proto: "tcp", result: "requested" }, null],
    ]);
  });

  it("keeps the request when the outcome of an unknown change cannot be written, and still says it is unknown", async () => {
    const id = await cloudnetNode();
    sent.fn = async (_node, type) => {
      if (type === "cloudnet.ports") return LIST;
      throw new OrderError("It did not answer", "TIMEOUT");
    };
    const create = ProjectLogModel.create.bind(ProjectLogModel);
    let writes = 0;
    const spy = vi.spyOn(ProjectLogModel, "create").mockImplementation((async (doc: unknown) => {
      if (++writes === 2) throw new Error("The database went away");
      return create(doc as never);
    }) as never);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await caught(service.restartCloudnet(id, admin))).toMatchObject({ name: "OutcomeUnknown", code: "TIMEOUT" });
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
    expect(await trail()).toEqual([["CLOUDNET_RESTARTED", { nodeId: id, nodeName: "lobby", result: "requested" }, null]]);
  });

  it("sends nothing when the request cannot be written to the log", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => LIST;
    const spy = vi.spyOn(ProjectLogModel, "create").mockRejectedValue(new Error("The database went away"));
    try {
      await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin));
      await caught(service.restartCloudnet(id, admin));
    } finally {
      spy.mockRestore();
    }
    expect(outbox.sendOrder).not.toHaveBeenCalled();
  });

  it.each([
    [80, "tcp"],
    [1023, "udp"],
    [1410, "tcp"],
    [2812, "tcp"],
    [51820, "udp"],
  ])("refuses port %i/%s with RESERVED_PORT before it asks the node", async (port, proto) => {
    const id = await cloudnetNode();
    for (const change of [service.openNodePort, service.closeNodePort]) {
      expect(await caught(change(id, { port, proto }, admin))).toMatchObject({ name: "HostError", code: "RESERVED_PORT" });
    }
    expect(outbox.sendOrder).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it.each([
    ["a port as text", { port: "25570", proto: "tcp" }],
    ["no protocol", { port: 25570 }],
    ["another protocol", { port: 25570, proto: "sctp" }],
    ["a field more", { port: 25570, proto: "tcp", comment: "x" }],
    ["a port past 65535", { port: 65536, proto: "tcp" }],
    ["nothing", null],
  ])("refuses %s with 400 before it asks the node", async (_what, spec) => {
    const id = await cloudnetNode();
    expect(await caught(service.openNodePort(id, spec, admin))).toMatchObject({ statusCode: 400 });
    expect(outbox.sendOrder).not.toHaveBeenCalled();
  });

  it.each([
    ["RESERVED_PORT", "cloudnet.openPort"],
    ["FIXED_PORT", "cloudnet.openPort"],
    ["TOO_MANY_PORTS", "cloudnet.openPort"],
    ["NOT_OPENED", "cloudnet.closePort"],
    ["REFUSED", "cloudnet.openPort"],
  ])("audits the node's refusal %s as refused, and passes it on", async (code, type) => {
    const id = await cloudnetNode();
    sent.fn = async () => {
      throw new OrderError("The node refused", code, `Refused: ${code}`);
    };
    const change = type === "cloudnet.openPort" ? service.openNodePort : service.closeNodePort;
    expect(await caught(change(id, { port: 25570, proto: "tcp" }, admin))).toMatchObject({
      name: "HostError",
      code,
      message: `Refused: ${code}`,
    });
    expect(types()).toEqual([type]);
    await expectTrail(
      type === "cloudnet.openPort" ? "NODE_PORT_OPENED" : "NODE_PORT_CLOSED",
      { nodeId: id, nodeName: "lobby", port: 25570, proto: "tcp" },
      { result: "refused", error: code },
    );
  });

  it.each(["WRONG_ROLE", "BUSY", "NOT_ACTIVE", "UNKNOWN_ORDER"])(
    "audits an order the panel or the runner refused before it was carried out (%s) as refused",
    async (code) => {
      const id = await cloudnetNode();
      sent.fn = async () => {
        throw new OrderError("refused", code);
      };
      await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin));
      await expectTrail(
        "NODE_PORT_OPENED",
        { nodeId: id, nodeName: "lobby", port: 25570, proto: "tcp" },
        { result: "refused", error: code },
      );
      expect(types()).toEqual(["cloudnet.openPort"]);
    },
  );
});

describe("a port change whose outcome is not known (S-M3)", () => {
  it.each([
    ["HELPER_UNREACHABLE", "cloudnet.openPort", "NODE_PORT_OPENED"],
    ["TIMEOUT", "cloudnet.openPort", "NODE_PORT_OPENED"],
    ["HELPER_UNREACHABLE", "cloudnet.closePort", "NODE_PORT_CLOSED"],
    ["TIMEOUT", "cloudnet.closePort", "NODE_PORT_CLOSED"],
    ["DROPPED", "cloudnet.openPort", "NODE_PORT_OPENED"],
    ["HOST_MESSAGE", "cloudnet.openPort", "NODE_PORT_OPENED"],
  ])("is audited as unknown after %s of %s, before the panel reads the ports again", async (code, type, action) => {
    const id = await cloudnetNode();
    let loggedWhenAsked = -1;
    sent.fn = async (_node, given) => {
      if (given === "cloudnet.ports") {
        loggedWhenAsked = (await audits()).length;
        return LIST;
      }
      throw new OrderError("It did not answer", code);
    };
    const change = type === "cloudnet.openPort" ? service.openNodePort : service.closeNodePort;
    const err = await caught(change(id, { port: 25570, proto: "tcp" }, admin));
    expect(err).toMatchObject({ name: "OutcomeUnknown", statusCode: 502, code, ports: LIST });
    expect(String(err.message)).toMatch(/^It is not known whether port 25570\/tcp was (opened|closed) on node lobby: /);
    expect(types()).toEqual([type, "cloudnet.ports"]);
    expect(loggedWhenAsked).toBe(2);
    await expectTrail(
      action,
      { nodeId: id, nodeName: "lobby", port: 25570, proto: "tcp" },
      { result: "unknown", error: code },
    );
  });

  it("tells the client no text of the database, and no path of the host (S-M2)", async () => {
    const id = await cloudnetNode();
    const mongo = Object.assign(new Error("E11000 duplicate key error collection: aethera.nodes index: name_1"), {
      name: "MongoServerError",
      code: 11000,
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      sent.fn = async (_node, type) => {
        if (type === "cloudnet.ports") return LIST;
        throw mongo;
      };
      const raw = await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin));
      expect(raw).toMatchObject({ name: "OutcomeUnknown", code: "FAILED" });
      expect(String(raw.message)).toMatch(/: Internal error$/);
      expect(String(raw.message)).not.toContain("E11000");
      const restart = await caught(service.restartCloudnet(id, admin));
      expect(String(restart.message)).toMatch(/: Internal error$/);

      sent.fn = async (_node, type) => {
        if (type === "cloudnet.ports") return LIST;
        throw new OrderError("failed", "HOST_MESSAGE", "ufw failed: /usr/sbin/ufw: cannot read /etc/ufw/user.rules");
      };
      const { POST } = await import("@/app/api/nodes/[id]/ports/route");
      const res = await POST(
        req(`/api/nodes/${id}/ports`, "POST", await headersFor(MANAGER), { port: 25570, proto: "tcp" }),
        ctx({ id }),
      );
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body).toMatchObject({ code: "HOST_MESSAGE", outcome: "unknown", ports: LIST });
      expect(body.error).toContain("Node lobby: ufw failed:");
      expect(body.error).not.toMatch(/\/usr\/sbin|\/etc\/ufw/);
    } finally {
      quiet.mockRestore();
    }
  });

  it("is audited even when the node cannot be asked again; the list is then unknown too", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => {
      throw new OrderError("gone", "TIMEOUT");
    };
    const err = await caught(service.openNodePort(id, { port: 25570, proto: "udp" }, admin));
    expect(err).toMatchObject({ name: "OutcomeUnknown", ports: null });
    expect((await audits()).map((a) => (a.details as { result?: string }).result)).toEqual(["requested", "unknown"]);
  });

  it("answers the route with the outcome and the list it read again, so the page shows the truth", async () => {
    const id = await cloudnetNode();
    sent.fn = async (_node, given) => {
      if (given === "cloudnet.ports") return LIST;
      throw new OrderError("It did not answer", "HELPER_UNREACHABLE");
    };
    const { POST } = await import("@/app/api/nodes/[id]/ports/route");
    const res = await POST(
      req(`/api/nodes/${id}/ports`, "POST", await headersFor(MANAGER), { port: 25570, proto: "tcp" }),
      ctx({ id }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "HELPER_UNREACHABLE", outcome: "unknown", ports: LIST });
  });

  it("names a port the owner opened outside the panel by its code: 409, refused, not unknown (the node left it alone)", async () => {
    const id = await cloudnetNode();
    const words =
      "25570/tcp is already open outside the panel: ufw has a rule for it that the panel did not add, so the panel neither opens nor closes it";
    sent.fn = async () => {
      throw new OrderError("refused", "OPEN_OUTSIDE_PANEL", words);
    };
    // The node's own refusal (HOST_CODES), with its words, not "could not do it".
    expect(await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin))).toMatchObject({
      name: "HostError",
      code: "OPEN_OUTSIDE_PANEL",
      message: words,
    });
    // A conflict with the node's state (CONFLICT_CODES), not a fault of the request (400).
    const { POST } = await import("@/app/api/nodes/[id]/ports/route");
    const res = await POST(
      req(`/api/nodes/${id}/ports`, "POST", await headersFor(MANAGER), { port: 25570, proto: "tcp" }),
      ctx({ id }),
    );
    const body = await res.json();
    expect([res.status, body.code, body.error, body.outcome]).toEqual([409, "OPEN_OUTSIDE_PANEL", words, undefined]);
    // Refused before the node acted (REFUSED_BEFORE_ACTING): its request and its refusal are
    // logged, never an unknown outcome, and the node is not asked again for its ports.
    expect(
      (await audits()).map((a) => [(a.details as { result?: string }).result, (a.details as { error?: string }).error]),
    ).toEqual([
      ["requested", undefined],
      ["refused", "OPEN_OUTSIDE_PANEL"],
      ["requested", undefined],
      ["refused", "OPEN_OUTSIDE_PANEL"],
    ]);
    expect(types()).toEqual(["cloudnet.openPort", "cloudnet.openPort"]);
    // The words alone make no code: a REFUSED keeps its own.
    sent.fn = async () => {
      throw new OrderError("refused", "REFUSED", words);
    };
    expect(await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin))).toMatchObject({
      code: "REFUSED",
    });
  });

  const NOT_SENT =
    "The CloudNet helper is still at work on an earlier request, so this one was not sent: try again in a minute";

  it.each([
    ["a runner that names it", "HELPER_BUSY"],
    ["an older runner, which said it with HELPER_UNREACHABLE and these words", "HELPER_UNREACHABLE"],
  ])("puts a change the runner did not send (%s) with the refusals: nothing changed, logged as refused, no read of the ports", async (_who, code) => {
    const id = await cloudnetNode();
    sent.fn = async () => {
      throw new OrderError("failed", code, NOT_SENT);
    };
    const err = await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin));
    expect(err).toMatchObject({ name: "HostError", code: "HELPER_BUSY", message: NOT_SENT });
    expect((await audits()).map((a) => (a.details as { result?: string }).result)).toEqual(["requested", "refused"]);
    expect(types()).toEqual(["cloudnet.openPort"]);
  });

  it("keeps HELPER_UNREACHABLE with any other words as an unknown outcome", async () => {
    const id = await cloudnetNode();
    sent.fn = async (_node, type) => {
      if (type === "cloudnet.ports") return LIST;
      throw new OrderError("failed", "HELPER_UNREACHABLE", "The CloudNet helper did not answer within 35 s");
    };
    expect(await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin))).toMatchObject({
      name: "OutcomeUnknown",
      code: "HELPER_UNREACHABLE",
    });
  });

  it("answers a restart the runner did not send as a refusal (409 HELPER_BUSY), not as an unknown outcome", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => {
      throw new OrderError("failed", "HELPER_BUSY", NOT_SENT);
    };
    const { POST } = await import("@/app/api/nodes/[id]/cloudnet/restart/route");
    const res = await POST(req(`/api/nodes/${id}/cloudnet/restart`, "POST", await headersFor(MANAGER), {}), ctx({ id }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "HELPER_BUSY" });
  });
});

describe("restarting CloudNet", () => {
  it("answers restarting and audits it", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => ({ state: "restarting" });
    expect(await service.restartCloudnet(id, admin)).toEqual({ state: "restarting" });
    expect(vi.mocked(outbox.sendOrder).mock.calls).toEqual([
      [id, "cloudnet.restart", {}, orderTimeoutMs("cloudnet.restart", {})],
    ]);
    await expectTrail("CLOUDNET_RESTARTED", { nodeId: id, nodeName: "lobby" }, {});
  });

  it("audits a restart whose outcome is not known, and one the node refused, each with its outcome", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => {
      throw new OrderError("It did not answer", "HELPER_UNREACHABLE");
    };
    expect(await caught(service.restartCloudnet(id, admin))).toMatchObject({ name: "OutcomeUnknown" });
    sent.fn = async () => {
      throw new OrderError("refused", "REFUSED");
    };
    expect(await caught(service.restartCloudnet(id, admin))).toMatchObject({ code: "REFUSED" });
    expect(await trail()).toEqual([
      ["CLOUDNET_RESTARTED", { nodeId: id, nodeName: "lobby", result: "requested" }, null],
      ["CLOUDNET_RESTARTED", { nodeId: id, nodeName: "lobby", result: "unknown", error: "HELPER_UNREACHABLE" }, "request"],
      ["CLOUDNET_RESTARTED", { nodeId: id, nodeName: "lobby", result: "requested" }, null],
      ["CLOUDNET_RESTARTED", { nodeId: id, nodeName: "lobby", result: "refused", error: "REFUSED" }, "request"],
    ]);
  });
});

describe("the orders to the node's helper", () => {
  it("wait longer than the runner's own budget for each: the helper, the relay, the metrics (M6)", () => {
    // The runner's budgets, as it has them: a change there is seen here.
    for (const type of ["cloudnet.ports", "cloudnet.openPort", "cloudnet.closePort", "cloudnet.restart"] as const) {
      expect(orderTimeoutMs(type, {})).toBeGreaterThan(HELPER_ASK_MAX_MS);
    }
    expect(orderTimeoutMs("cloudnet.rest", {})).toBeGreaterThan(RELAY_CALL_MAX_MS);
    expect(orderTimeoutMs("cloudnet.hostMetrics", {})).toBeGreaterThan(HOST_METRICS_MAX_MS);
    // A request that waited in the runner's line goes out only with HELPER_SEND_MIN_MS of its
    // HELPER_ASK_MAX_MS left: waiting and sending stay within that budget, so within the panel's wait.
    expect(HELPER_SEND_MIN_MS).toBeGreaterThan(0);
    expect(HELPER_SEND_MIN_MS).toBeLessThan(HELPER_ASK_MAX_MS);
  });

  it("are given one at a time per node: the next only once the last has its answer", async () => {
    const id = await cloudnetNode();
    const answers: ((list: PortList) => void)[] = [];
    sent.fn = () => new Promise<PortList>((resolve) => answers.push(resolve as (list: PortList) => void));
    const first = service.openNodePort(id, { port: 25570, proto: "tcp" }, admin);
    const second = service.openNodePort(id, { port: 25571, proto: "tcp" }, admin);
    const third = service.listNodePorts(id);
    // Each looks the node up first, so they may queue in any order: one at a
    // time is what holds, not which comes first.
    for (let n = 1; n <= 3; n++) {
      await vi.waitFor(() => expect(answers).toHaveLength(n), { timeout: 10_000 });
      // The next is not given while this one waits for its answer.
      await new Promise((r) => setTimeout(r, 50));
      expect(answers).toHaveLength(n);
      answers[n - 1](LIST);
    }
    expect(await Promise.all([first, second, third])).toEqual([LIST, LIST, LIST]);
    expect(types().sort()).toEqual(["cloudnet.openPort", "cloudnet.openPort", "cloudnet.ports"]);
  });

  it(`hold at most ${LINE_MAX} per node, the one carried out included; one more is refused with BUSY and sends nothing (S-M3)`, async () => {
    const id = await cloudnetNode();
    const answers: ((list: PortList) => void)[] = [];
    sent.fn = () => new Promise<PortList>((resolve) => answers.push(resolve as (list: PortList) => void));
    const inLine = Array.from({ length: LINE_MAX }, () => service.listNodePorts(id));
    await vi.waitFor(() => expect(lineSize(id)).toBe(LINE_MAX), { timeout: 10_000 });
    expect(await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin))).toMatchObject({
      statusCode: 409,
      code: "BUSY",
      message: "Port changes for this node are still under way",
    });
    const { POST } = await import("@/app/api/nodes/[id]/ports/route");
    const res = await POST(
      req(`/api/nodes/${id}/ports`, "POST", await headersFor(MANAGER), { port: 25570, proto: "tcp" }),
      ctx({ id }),
    );
    expect([res.status, (await res.json()).code]).toEqual([409, "BUSY"]);
    expect(types()).toEqual(["cloudnet.ports"]);
    expect(await audits()).toEqual([]);
    // The line moves on, and takes new orders once it has room.
    for (let n = 1; n <= LINE_MAX; n++) {
      await vi.waitFor(() => expect(answers).toHaveLength(n), { timeout: 10_000 });
      answers[n - 1](LIST);
    }
    expect(await Promise.all(inLine)).toEqual(Array(LINE_MAX).fill(LIST));
    await vi.waitFor(() => expect(lineSize(id)).toBe(0));
    sent.fn = async () => LIST;
    expect(await service.openNodePort(id, { port: 25570, proto: "tcp" }, admin)).toEqual(LIST);
  });

  it("drop an order whose request was given up before its turn: not sent, not logged (S-M3)", async () => {
    const id = await cloudnetNode();
    let answer: (list: PortList) => void = () => {};
    sent.fn = () => new Promise<PortList>((resolve) => (answer = resolve as (list: PortList) => void));
    const first = service.listNodePorts(id);
    await vi.waitFor(() => expect(types()).toHaveLength(1), { timeout: 10_000 });
    const gone = new AbortController();
    const second = service.openNodePort(id, { port: 25570, proto: "tcp" }, admin, gone.signal);
    // Through the route too: the request's own signal is passed on.
    const viaRoute = new AbortController();
    const { POST } = await import("@/app/api/nodes/[id]/ports/route");
    const routed = POST(
      new NextRequest(`http://localhost:3000/api/nodes/${id}/ports`, {
        method: "POST",
        headers: await headersFor(MANAGER),
        body: JSON.stringify({ port: 25571, proto: "tcp" }),
        signal: viaRoute.signal,
      }),
      ctx({ id }),
    );
    await vi.waitFor(() => expect(lineSize(id)).toBe(3), { timeout: 10_000 });
    gone.abort();
    viaRoute.abort();
    answer(LIST);
    expect(await first).toEqual(LIST);
    expect(await caught(second)).toMatchObject({ code: "ABORTED" });
    expect((await (await routed).json()).code).toBe("ABORTED");
    expect(types()).toEqual(["cloudnet.ports"]);
    expect(await audits()).toEqual([]);
    // One given up while it is carried out is not dropped: the order is out.
    const late = new AbortController();
    sent.fn = async () => {
      late.abort();
      return LIST;
    };
    expect(await service.openNodePort(id, { port: 25570, proto: "tcp" }, admin, late.signal)).toEqual(LIST);
    expect(await audits()).toHaveLength(2);
  });

  it("go on after one that failed", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => {
      throw new OrderError("refused", "FIXED_PORT");
    };
    await caught(service.openNodePort(id, { port: 25565, proto: "tcp" }, admin));
    sent.fn = async () => LIST;
    expect(await service.listNodePorts(id)).toEqual(LIST);
  });
});

describe("which nodes are asked", () => {
  it("refuses a servers node, and one from before roles, with WRONG_ROLE (409), and sends nothing", async () => {
    const servers = (
      await NodeModel.create({ name: "berlin", state: "active", createdBy: admin })
    )._id.toString();
    const legacy = await legacyNode();
    sent.fn = async () => LIST;
    for (const id of [servers, legacy]) {
      // One after the other: each call starts only when the last was caught.
      for (const call of [
        () => service.listNodePorts(id),
        () => service.openNodePort(id, { port: 25570, proto: "tcp" }, admin),
        () => service.closeNodePort(id, { port: 25570, proto: "tcp" }, admin),
        () => service.restartCloudnet(id, admin),
        () => service.cloudnetHostMetrics(id),
        () => service.cloudnetRest(id, { method: "GET", path: "/api/v3/node", query: {} }),
      ]) {
        expect(await caught(call())).toMatchObject({ statusCode: 409, code: "WRONG_ROLE" });
      }
    }
    expect(outbox.sendOrder).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it("answers 404 for a node that is not there or not active", async () => {
    const pending = await cloudnetNode("waiting", "pending");
    for (const id of [pending, new mongoose.Types.ObjectId().toString(), "nope"]) {
      expect(await caught(service.listNodePorts(id))).toMatchObject({ statusCode: 404 });
    }
    expect(outbox.sendOrder).not.toHaveBeenCalled();
  });

  it("answers HOST_UNREACHABLE for a node that is offline, and sends nothing", async () => {
    const id = await cloudnetNode();
    online.value = false;
    expect(await caught(service.openNodePort(id, { port: 25570, proto: "tcp" }, admin))).toMatchObject({
      code: "HOST_UNREACHABLE",
    });
    expect(outbox.sendOrder).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });
});

describe("the REST relay", () => {
  it("refuses /api/v3/user with PATH_REFUSED and sends nothing", async () => {
    const id = await cloudnetNode();
    for (const path of ["/api/v3/user", "/api/v3/user/1", "/api/v3/auth", "/api/v3/../user", "/other"]) {
      expect(await caught(service.cloudnetRest(id, { method: "GET", path, query: {} }))).toMatchObject({
        name: "HostError",
        code: "PATH_REFUSED",
      });
    }
    // Checked before the node is looked at.
    expect(
      await caught(service.cloudnetRest("nope", { method: "GET", path: "/api/v3/user", query: {} })),
    ).toMatchObject({ code: "PATH_REFUSED" });
    expect(outbox.sendOrder).not.toHaveBeenCalled();
  });

  it("makes only the calls the relay allows", async () => {
    const id = await cloudnetNode();
    for (const [method, path] of [
      ["POST", "/api/v3/node"],
      ["DELETE", "/api/v3/node"],
      ["GET", "/api/v3/module"],
      ["GET", "/api/v3/database"],
      ["GET", "/api/v3/node/config"],
    ] as const) {
      expect(await caught(service.cloudnetRest(id, { method, path, query: {} } as never))).toMatchObject({
        code: "PATH_REFUSED",
      });
    }
    expect(outbox.sendOrder).not.toHaveBeenCalled();
    sent.fn = async () => ({ status: 204, contentType: null, body: "" });
    await service.cloudnetRest(id, { method: "GET", path: "/api/v3/node/ping", query: {} });
    expect(types()).toEqual(["cloudnet.rest"]);
  });

  it("relays GET /api/v3/node and answers CloudNet's answer as it is", async () => {
    const id = await cloudnetNode();
    const answer = { status: 200, contentType: "application/json", body: '{"node":"<b>x</b>"}' };
    sent.fn = async () => answer;
    expect(await service.cloudnetRest(id, { method: "GET", path: "/api/v3/node", query: {} })).toEqual(answer);
    expect(vi.mocked(outbox.sendOrder).mock.calls).toEqual([
      [id, "cloudnet.rest", { method: "GET", path: "/api/v3/node", query: {} }, orderTimeoutMs("cloudnet.rest", {})],
    ]);
  });

  it("refuses a malformed call with 400", async () => {
    const id = await cloudnetNode();
    expect(
      await caught(service.cloudnetRest(id, { method: "TRACE", path: "/api/v3/node", query: {} } as never)),
    ).toMatchObject({ statusCode: 400 });
    expect(outbox.sendOrder).not.toHaveBeenCalled();
  });

  it("passes on the node's own codes", async () => {
    const id = await cloudnetNode();
    for (const code of ["CLOUDNET_UNREACHABLE", "REST_AUTH_FAILED"]) {
      sent.fn = async () => {
        throw new OrderError("failed", code, `CloudNet: ${code}`);
      };
      expect(
        await caught(service.cloudnetRest(id, { method: "GET", path: "/api/v3/node", query: {} })),
      ).toMatchObject({ name: "HostError", code });
    }
  });
});

describe("the routes", () => {
  it("are refused without nodes.manage (403), and ask nothing", async () => {
    const id = await cloudnetNode();
    sent.fn = async () => LIST;
    const ports = await import("@/app/api/nodes/[id]/ports/route");
    const restart = await import("@/app/api/nodes/[id]/cloudnet/restart/route");
    const headers = await headersFor(OTHER_ADMIN);
    const spec = { port: 25570, proto: "tcp" };
    expect((await ports.GET(req(`/api/nodes/${id}/ports`, "GET", headers), ctx({ id }))).status).toBe(403);
    expect((await ports.POST(req(`/api/nodes/${id}/ports`, "POST", headers, spec), ctx({ id }))).status).toBe(403);
    expect((await ports.DELETE(req(`/api/nodes/${id}/ports`, "DELETE", headers, spec), ctx({ id }))).status).toBe(
      403,
    );
    expect(
      (await restart.POST(req(`/api/nodes/${id}/cloudnet/restart`, "POST", headers), ctx({ id }))).status,
    ).toBe(403);
    expect(outbox.sendOrder).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it("answer the list, open, close and restart with nodes.manage", async () => {
    const id = await cloudnetNode();
    const ports = await import("@/app/api/nodes/[id]/ports/route");
    const restart = await import("@/app/api/nodes/[id]/cloudnet/restart/route");
    const headers = await headersFor(MANAGER);
    const spec = { port: 25570, proto: "tcp" };
    sent.fn = async (_node, type) => (type === "cloudnet.restart" ? { state: "restarting" } : LIST);
    const list = await ports.GET(req(`/api/nodes/${id}/ports`, "GET", headers), ctx({ id }));
    expect([list.status, await list.json()]).toEqual([200, LIST]);
    expect((await ports.POST(req(`/api/nodes/${id}/ports`, "POST", headers, spec), ctx({ id }))).status).toBe(200);
    expect((await ports.DELETE(req(`/api/nodes/${id}/ports`, "DELETE", headers, spec), ctx({ id }))).status).toBe(
      200,
    );
    const restarted = await restart.POST(req(`/api/nodes/${id}/cloudnet/restart`, "POST", headers), ctx({ id }));
    expect([restarted.status, await restarted.json()]).toEqual([200, { state: "restarting" }]);
    expect((await audits()).map((a) => a.action).sort()).toEqual(
      ["CLOUDNET_RESTARTED", "NODE_PORT_CLOSED", "NODE_PORT_OPENED"].flatMap((a) => [a, a]).sort(),
    );
  });

  it.each([
    [{ port: 80, proto: "tcp" }, null, 400, "RESERVED_PORT"],
    [{ port: 25565, proto: "tcp" }, "FIXED_PORT", 409, "FIXED_PORT"],
    [{ port: 25570, proto: "tcp" }, "TOO_MANY_PORTS", 409, "TOO_MANY_PORTS"],
    [{ port: 25570, proto: "tcp" }, "TIMEOUT", 502, "TIMEOUT"],
  ])("map %o (the node: %s) to %i %s", async (spec, nodeCode, status, code) => {
    const id = await cloudnetNode();
    sent.fn = async (_node, type) => {
      if (type === "cloudnet.ports") return LIST;
      throw new OrderError("failed", nodeCode ?? "FAILED");
    };
    const { POST } = await import("@/app/api/nodes/[id]/ports/route");
    const res = await POST(req(`/api/nodes/${id}/ports`, "POST", await headersFor(MANAGER), spec), ctx({ id }));
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(code);
  });

  it("map a servers node to 409 WRONG_ROLE and an offline node to 503", async () => {
    const servers = (await NodeModel.create({ name: "berlin", state: "active", createdBy: admin }))._id.toString();
    const id = await cloudnetNode();
    const { GET } = await import("@/app/api/nodes/[id]/ports/route");
    const headers = await headersFor(MANAGER);
    const wrong = await GET(req(`/api/nodes/${servers}/ports`, "GET", headers), ctx({ id: servers }));
    expect([wrong.status, (await wrong.json()).code]).toEqual([409, "WRONG_ROLE"]);
    online.value = false;
    const away = await GET(req(`/api/nodes/${id}/ports`, "GET", headers), ctx({ id }));
    expect([away.status, (await away.json()).code]).toEqual([503, "HOST_UNREACHABLE"]);
  });
});

describe("a node's WireGuard peers (#63)", () => {
  const key = (n: number) => `${String.fromCharCode(65 + n).repeat(42)}A=`;
  const network = new mongoose.Types.ObjectId();
  /** Node `n` of a network, with its place in the cluster. */
  async function member(n: number, more: Record<string, unknown> = {}, state: NodeClusterState = "member") {
    const made = await NodeModel.create({
      name: `vm-${n}`,
      state: "active",
      role: "cloudnet",
      network,
      createdBy: admin,
      cluster: { state, address: `10.80.3.${n}`, publicKey: key(n), cloudnetId: `Node-${n}`, outdated: false },
      ...more,
    });
    return made._id.toString();
  }
  const peer = (n: number) => ({ publicKey: key(n), host: `203.0.113.${n}`, port: 51820, address: `10.80.3.${n}` });
  const named = (n: number) => ({ publicKey: key(n), address: `10.80.3.${n}` });
  const spec = (...peers: ReturnType<typeof peer>[]) => ({ address: "10.80.3.1", range: "10.80.3.0/24", peers });
  const given = () => vi.mocked(outbox.sendOrder).mock.calls.map(([, type, args]) => [type, args]);

  beforeEach(() => {
    sent.fn = async () => ({});
  });

  it("are the active nodes of its own network, as they are when the order goes out", async () => {
    const id = await member(1);
    await member(2);
    const late = await member(3);
    await member(4, { state: "revoked" });
    await member(5, { network: new mongoose.Types.ObjectId() });
    // The order before it holds the line until one was revoked.
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    sent.fn = async (_id, type) => (type === "cloudnet.cluster" ? held.then(() => ({})) : {});
    const first = service.nodeClusterStatus(id);
    await vi.waitFor(() => expect(given()).toHaveLength(1));
    const order = service.setNodeWireguard(id, spec(peer(2), peer(3), peer(4), peer(5), { ...peer(6), address: "10.80.3.60" }));
    await NodeModel.updateOne({ _id: late }, { $set: { state: "revoked" } });
    go();
    await Promise.all([first, order]);
    expect(given().at(-1)).toEqual(["cloudnet.wireguard", spec(peer(2))]);
  });

  it("count with their key and their address together", async () => {
    const id = await member(1);
    await member(2);
    await member(3);
    await service.setNodeWireguard(id, spec({ ...peer(2), address: "10.80.3.3" }, { ...peer(3), address: "10.80.3.2" }));
    expect(given()).toEqual([["cloudnet.wireguard", spec()]]);
  });

  it("are named by key and address, and no more than a node can have, when all others are to go", async () => {
    const id = await member(1);
    await member(2);
    await member(3, { state: "revoked" });
    await member(4, { cluster: undefined });
    await service.keepNodePeers(id);
    expect(given()).toEqual([["cloudnet.wireguard", { keep: [named(2)] }]]);

    // The one that is only joining is the one too many.
    await member(5, {}, "joining");
    for (let n = 6; n <= 19; n++) await member(n);
    await service.keepNodePeers(id);
    const { keep } = given().at(-1)![1] as { keep: { address: string }[] };
    expect(keep).toHaveLength(15);
    expect(keep.map((one) => one.address)).not.toContain("10.80.3.5");
  });

  it("go only to a node that is there", async () => {
    const id = await member(1);
    online.value = false;
    await expect(service.keepNodePeers(id)).rejects.toMatchObject({ code: "HOST_UNREACHABLE" });
    expect(given()).toEqual([]);
  });
});
