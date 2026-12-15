import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// The database reads an id in upper-case hex as the same one as its lower-case
// text. What the panel keeps by the id's text (a runner's sessions, the
// operations and writes under way on a server, a server's host) must not be
// got around by sending the other spelling.

let sessionToken = "";
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "access_token" ? { value: sessionToken } : undefined) }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let RouteHoldModel: typeof import("@/lib/db/models/route-hold").RouteHoldModel;
let nodes: typeof import("@/lib/nodes/node.service");
let sessions: typeof import("@/lib/nodes/sessions");
let outbox: typeof import("@/lib/nodes/outbox");
let presence: typeof import("@/lib/nodes/presence");
let bulk: typeof import("@/lib/nodes/bulk");
let lifecycle: typeof import("@/lib/docker/lifecycle-ops");
let gate: typeof import("@/lib/services/server-move-gate");
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;

// Ids with letters in them: their upper-case text is another text.
const ADMIN = "65fabc0000000000000000a1";
const MEMBER = "65fabc0000000000000000b2";
const VIEWER = "65fabc0000000000000000c3";
const NODE = "65fabc0000000000000000d4";
const SERVER = "65fabc0000000000000000e5";
const upper = (id: string) => id.toUpperCase();

type Route = (req: NextRequest, ctx: { params: Promise<Record<string, unknown>> }) => Promise<Response>;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  RouteHoldModel = (await import("@/lib/db/models/route-hold")).RouteHoldModel;
  nodes = await import("@/lib/nodes/node.service");
  sessions = await import("@/lib/nodes/sessions");
  outbox = await import("@/lib/nodes/outbox");
  presence = await import("@/lib/nodes/presence");
  bulk = await import("@/lib/nodes/bulk");
  lifecycle = await import("@/lib/docker/lifecycle-ops");
  gate = await import("@/lib/services/server-move-gate");
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
});

afterAll(async () => {
  outbox.dropAll();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  for (const model of [UserModel, ProjectModel, ServerModel, NodeModel, ProjectLogModel, RouteHoldModel]) {
    await (model as mongoose.Model<unknown>).deleteMany({});
  }
  outbox.dropAll();
  sessions.resetSessions();
  presence.forgetAll();

  const permissions = [
    { name: "nodes.manage", allow: true },
    { name: "admin.system", allow: true },
  ];
  await UserModel.create([
    { _id: ADMIN, username: "admin", email: "admin@test.com", passwordHash: "x", roles: [], permissions },
    { _id: MEMBER, username: "member", email: "member@test.com", passwordHash: "x", roles: [] },
    { _id: VIEWER, username: "viewer", email: "viewer@test.com", passwordHash: "x", roles: [] },
  ]);
  await ProjectModel.create({
    name: "Proj",
    key: "proj",
    owner: ADMIN,
    members: [
      { userId: MEMBER, role: "member" },
      { userId: VIEWER, role: "member" },
    ],
  });
  await NodeModel.create({
    _id: NODE,
    name: "berlin",
    state: "active",
    role: "servers",
    publicKey: "a-key",
    serverHardening: false,
    createdBy: ADMIN,
  });
});

/** The node calls the panel: online. Its orders wait, none is answered. */
function nodeOnline() {
  presence.touch(NODE);
}

/** The node is away: what waits for it fails, and what would be sent next is refused, so a start on it ends. */
function nodeGone() {
  presence.forgetAll();
  outbox.dropAll();
}

async function serverOnNode(fields: Record<string, unknown> = {}) {
  await ServerModel.create({
    _id: SERVER,
    name: "MC",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    serverType: "vanilla",
    version: "1.21.4",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25570,
    memory: 1024,
    status: "stopped",
    host: NODE,
    access: [{ userId: MEMBER, permissions: ["server.start", "server.stop", "server.files"] }],
    ...fields,
  });
}

async function call(
  handler: unknown,
  params: Record<string, unknown>,
  options: { as?: string; method?: string; body?: unknown; query?: string } = {},
): Promise<Response> {
  const { token } = await signAccessToken(options.as ?? ADMIN, []);
  const req = new NextRequest(`http://localhost/api/x${options.query ?? ""}`, {
    method: options.method ?? "POST",
    headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return (handler as Route)(req, { params: Promise.resolve(params) });
}

async function until(check: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const storedStatus = async () => (await ServerModel.findById(SERVER).select("status").lean())?.status;

describe("a node, by its id in upper-case hex", () => {
  it("is revoked for good: its live session ends, its orders fail, its transfers close", async () => {
    nodeOnline();
    const { token } = sessions.openSession(NODE, "a-key", "nonce");
    const order = outbox.sendOrder(NODE, "node.version", {}, 5_000).then(
      () => "answered",
      (err: Error) => err.message,
    );
    await until(() => outbox.pendingCount(NODE) === 1);
    bulk.openUpload(NODE, { pieces: 1, onPiece: async () => {} });
    expect(sessions.findSession(token)).not.toBeNull();

    const { POST } = await import("@/app/api/nodes/[id]/revoke/route");
    expect((await call(POST, { id: upper(NODE) })).status).toBe(200);

    expect(sessions.findSession(token)).toBeNull();
    expect(await order).toMatch(/revoked/i);
    expect(bulk.transferCount(NODE)).toBe(0);
    expect(presence.isConnected(NODE)).toBe(false);
    // The log names the node by the id its record has.
    expect((await ProjectLogModel.findOne({ action: "NODE_REVOKED" }).lean())?.details).toMatchObject({ nodeId: NODE });
  });

  it("is not removed while a server is on it", async () => {
    await serverOnNode();
    const { GET, POST } = await import("@/app/api/nodes/[id]/remove/route");
    expect(await (await call(GET, { id: upper(NODE) }, { method: "GET" })).json()).toEqual({ servers: 1, backups: 0, restoreCopies: [] });

    const res = await call(POST, { id: upper(NODE) }, { body: {} });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NODE_NOT_EMPTY");
    expect((await NodeModel.findById(NODE).lean())?.state).toBe("active");
  });

  it("keeps its players' domain while a server is reached by a name under it", async () => {
    await NodeModel.updateOne({ _id: NODE }, { $set: { playersDomain: "play.example.com" } });
    await serverOnNode({ port: 25565, route: { name: "survival" } });

    const { POST: preview } = await import("@/app/api/admin/routing/preview/route");
    const asked = await call(preview, {}, { body: { host: upper(NODE), playersDomain: "" } });
    expect(asked.status).toBe(409);

    const { PATCH } = await import("@/app/api/nodes/[id]/route");
    const res = await call(PATCH, { id: upper(NODE) }, { method: "PATCH", body: { playersDomain: "" } });
    expect(res.status).toBe(409);
    expect((await NodeModel.findById(NODE).lean())?.playersDomain).toBe("play.example.com");
  });

  // The services by themselves, whoever calls them.
  it("is revoked and removed by the services as its record names it", async () => {
    const { token } = sessions.openSession(NODE, "a-key", "nonce");
    await serverOnNode();
    expect(await nodes.leftOnNode(upper(NODE))).toEqual({ servers: 1, backups: 0, restoreCopies: [] });
    await expect(nodes.removeNode(upper(NODE), ADMIN, { leaveData: false })).rejects.toMatchObject({ code: "NODE_NOT_EMPTY" });

    await nodes.revokeNode(upper(NODE), ADMIN);
    expect(sessions.findSession(token)).toBeNull();

    nodeOnline();
    expect(await nodes.removeNode(upper(NODE), ADMIN, { leaveData: true })).toMatchObject({ servers: 1 });
    expect(presence.isConnected(NODE)).toBe(false);
    expect((await ProjectLogModel.findOne({ action: "NODE_REMOVED" }).lean())?.details).toMatchObject({ nodeId: NODE, servers: 1 });
  });
});

describe("a server, by its id in upper-case hex", () => {
  it("holds its start: nobody's look at it ends the start, and it is not started twice", async () => {
    nodeOnline();
    await serverOnNode();
    const { POST: start } = await import("@/app/api/servers/[id]/start/route");
    const { GET: status } = await import("@/app/api/servers/[id]/status/route");

    expect((await call(start, { id: upper(SERVER) }, { as: MEMBER, body: {} })).status).toBe(202);
    await until(() => outbox.pendingCount(NODE) > 0);

    // Another member's page asks for the status while the node makes the container.
    const seen = await call(status, { id: SERVER }, { as: VIEWER, method: "GET" });
    expect((await seen.json()).status).toBe("starting");
    expect(lifecycle.isLifecycleOpActive(SERVER)).toBe(true);

    const again = await call(start, { id: upper(SERVER) }, { as: MEMBER, body: {} });
    expect(again.status).not.toBe(202);
    expect(outbox.pendingCount(NODE)).toBe(1);

    nodeGone();
    await until(() => !lifecycle.isLifecycleOpActive(SERVER) && !lifecycle.isLifecycleOpActive(upper(SERVER)));
  });

  it("has its file writes waited for by a move that begins meanwhile", async () => {
    nodeOnline();
    await serverOnNode();
    const { PUT } = await import("@/app/api/servers/[id]/files/[...path]/route");
    const writing = call(
      PUT,
      { id: upper(SERVER), path: ["server.properties"] },
      { as: MEMBER, method: "PUT", body: { content: "motd=mine" } },
    );
    await until(() => outbox.pendingCount(NODE) + bulk.transferCount(NODE) > 0);

    expect(await gate.writesSettled(SERVER, 0)).toBe(false);

    nodeGone();
    await writing;
    expect(await gate.writesSettled(SERVER, 1_000)).toBe(true);
  });

  it.each([
    ["its id in upper-case hex", upper(SERVER)],
    // A server action takes whatever value the client sent; the database reads this one as the id, too.
    ["its id in a list", [upper(SERVER)] as unknown as string],
  ])("holds a start that came as a server action, with %s", async (_what, serverId) => {
    nodeOnline();
    await serverOnNode();
    sessionToken = (await signAccessToken(MEMBER, [])).token;
    const { startServerAction } = await import("@/app/(app)/actions/servers");
    const started = startServerAction({ serverId }).catch((err: Error) => err);
    await until(() => outbox.pendingCount(NODE) > 0);

    expect(lifecycle.isLifecycleOpActive(SERVER)).toBe(true);
    const { syncServerStatus } = await import("@/lib/docker/status-sync");
    await syncServerStatus(SERVER);
    expect(await storedStatus()).toBe("starting");

    nodeGone();
    await started;
  });
});

describe("ids in a query or a body", () => {
  it("finds the audit log of a server by its id in upper-case hex", async () => {
    await ProjectLogModel.create({
      projectKey: "proj",
      action: "SERVER_STARTED",
      actor: MEMBER,
      details: { serverId: SERVER },
    });
    const { GET } = await import("@/app/api/admin/audit-log/route");
    const res = await call(GET, {}, { method: "GET", query: `?server=${upper(SERVER)}` });
    expect((await res.json()).total).toBe(1);
  });

  it("takes a host's id in either spelling and goes on with the one its records have", async () => {
    nodeOnline();
    expect(await nodes.placementFor("proj", upper(NODE))).toBe(NODE);
    expect(await nodes.placementFor("proj", "local")).toBeUndefined();
    expect(await nodes.placementFor("proj", null)).toBeUndefined();
    await expect(nodes.placementFor("proj", "berlin")).rejects.toMatchObject({ statusCode: 400 });

    const { normaliseHost } = await import("@/lib/services/server-move/hosts");
    expect(normaliseHost(upper(NODE))).toBe(NODE);
    expect(normaliseHost("local")).toBe("local");
    expect(() => normaliseHost([NODE])).toThrow(/not a host/i);

    // "Empty this host": the host it empties onto, from the body.
    const { POST } = await import("@/app/api/nodes/[id]/empty/route");
    const same = await call(POST, { id: NODE }, { body: { to: upper(NODE) } });
    expect(same.status).toBe(400);
    expect((await same.json()).error).toMatch(/must be another host/);
  });

  it("releases the name held on a host by the host's id in upper-case hex", async () => {
    await RouteHoldModel.create({ host: NODE, name: "survival", projectKey: "proj", until: new Date(Date.now() + 60_000) });
    const { DELETE } = (await import("@/app/api/admin/routing/holds/route")) as Record<string, unknown>;
    const res = await call(DELETE, {}, { method: "DELETE", body: { host: upper(NODE), name: "survival" } });
    expect(res.status).toBe(200);
    expect(await RouteHoldModel.countDocuments()).toBe(0);
  });
});
