import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { fakeHost } from "../nodes/harness/fake-host";

// The routes of the players' domain and the router: all need nodes.manage.

const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const online = vi.hoisted(() => ({ ids: new Set<string>() }));
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => hosts.byId.get("local"),
    hostFor: (record: { host?: string | null } | null | undefined) =>
      hosts.byId.get(!record?.host ? "local" : record.host) ?? real.hostFor(record),
  };
});
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => online.ids.has(id),
}));
vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async () => ({})),
}));
vi.mock("@/lib/routing/dns-check", () => ({
  checkDns: vi.fn(async (domain: string, expected: string | null) => ({
    result: "ok",
    name: `aethera-check-00000000.${domain}`,
    ips: expected ? [expected] : [],
  })),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let mongo: MongoMemoryServer;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let SystemSettingsModel: typeof import("@/lib/db/models/system-settings").SystemSettingsModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let sync: typeof import("@/lib/routing/routes-sync");
let UserModel: typeof import("@/lib/db/models/user").UserModel;

const ADMIN = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
const MANAGE = [{ name: "nodes.manage", allow: true }];
const NOT_MANAGE = [{ name: "admin.users", allow: true }];
let local: ReturnType<typeof fakeHost>;
let nodeHost: ReturnType<typeof fakeHost>;
let nodeId: string;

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
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  SystemSettingsModel = (await import("@/lib/db/models/system-settings")).SystemSettingsModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  sync = await import("@/lib/routing/routes-sync");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await ServerModel.deleteMany({});
  await SystemSettingsModel.deleteMany({});
  sync.forgetRoutes();
  (await import("@/lib/routing/dns-check-limit")).forgetDnsCheckTurns();
  delete process.env.AETHERA_LOCAL_HOST;
  hosts.byId.clear();
  online.ids.clear();
  local = fakeHost("local");
  hosts.byId.set("local", local.host);
  nodeHost = fakeHost("berlin");
  const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: ADMIN, runnerProtocol: 3 });
  nodeId = node._id.toString();
  hosts.byId.set(nodeId, nodeHost.host);
  online.ids.add(nodeId);
});

let n = 0;
async function headersFor(permissions: { name: string; allow: boolean }[]) {
  const userId = permissions === NOT_MANAGE ? OTHER : ADMIN;
  if (!(await UserModel.exists({ _id: userId }))) {
    await UserModel.collection.insertOne({
      _id: userId,
      username: `tester${++n}`,
      email: `tester${n}@test.com`,
      passwordHash: "x",
      roles: [],
      permissions,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  const { token } = await signAccessToken(userId.toString(), []);
  return { cookie: `access_token=${token}`, "content-type": "application/json" } as Record<string, string>;
}

const ctx = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) }) as never;

async function call(
  handler: (req: NextRequest, c: never) => Promise<Response>,
  path: string,
  method: string,
  permissions: { name: string; allow: boolean }[],
  body?: unknown,
  params: Record<string, string> = {},
) {
  const req = new NextRequest(`http://localhost${path}`, {
    method,
    headers: await headersFor(permissions),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return handler(req, ctx(params));
}

describe("the routing routes", () => {
  it("answer 403 without nodes.manage", async () => {
    const router = await import("@/app/api/nodes/[id]/router/route");
    const restart = await import("@/app/api/nodes/[id]/router/restart/route");
    const admin = await import("@/app/api/admin/routing/route");
    const adminRestart = await import("@/app/api/admin/routing/restart/route");
    const dns = await import("@/app/api/admin/routing/dns-check/route");
    const preview = await import("@/app/api/admin/routing/preview/route");
    const p = { id: nodeId };
    const cases = [
      () => call(router.GET, `/api/nodes/${nodeId}/router`, "GET", NOT_MANAGE, undefined, p),
      () => call(restart.POST, `/api/nodes/${nodeId}/router/restart`, "POST", NOT_MANAGE, undefined, p),
      () => call(admin.GET, "/api/admin/routing", "GET", NOT_MANAGE),
      () => call(admin.PATCH, "/api/admin/routing", "PATCH", NOT_MANAGE, { playersDomain: "mc.example.com" }),
      () => call(adminRestart.POST, "/api/admin/routing/restart", "POST", NOT_MANAGE),
      () => call(dns.POST, "/api/admin/routing/dns-check", "POST", NOT_MANAGE, { domain: "mc.example.com", address: "1.2.3.4" }),
      () => call(preview.POST, "/api/admin/routing/preview", "POST", NOT_MANAGE, { host: nodeId, playersDomain: "mc.example.com" }),
      () => call(preview.POST, "/api/admin/routing/preview", "POST", NOT_MANAGE, { host: "local", playersDomain: "mc.example.com" }),
    ];
    for (const run of cases) expect((await run()).status).toBe(403);
    expect(await SystemSettingsModel.countDocuments()).toBe(0);
    expect(nodeHost.routing.applied).toHaveLength(0);
  });

  it("PATCH /api/admin/routing answers 409 LOCAL_HOST_OFF with AETHERA_LOCAL_HOST=off", async () => {
    process.env.AETHERA_LOCAL_HOST = "off";
    const { PATCH } = await import("@/app/api/admin/routing/route");
    const res = await call(PATCH, "/api/admin/routing", "PATCH", MANAGE, { playersDomain: "mc.example.com" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "LOCAL_HOST_OFF" });
  });

  it("PATCH /api/admin/routing sets the domain of the panel's machine; GET shows it", async () => {
    const { PATCH, GET } = await import("@/app/api/admin/routing/route");
    expect((await call(PATCH, "/api/admin/routing", "PATCH", MANAGE, { playersDomain: "MC.example.com" })).status).toBe(
      200,
    );
    const view = await (await call(GET, "/api/admin/routing", "GET", MANAGE)).json();
    expect(view).toMatchObject({ domain: "mc.example.com", routing: "on", online: true });
  });

  it("PATCH /api/nodes/<id> sets a node's domain and tells the count when clearing is refused", async () => {
    const { PATCH } = await import("@/app/api/nodes/[id]/route");
    const p = { id: nodeId };
    const set = await call(PATCH, `/api/nodes/${nodeId}`, "PATCH", MANAGE, { playersDomain: "n1.example.com" }, p);
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ changedAddresses: 0 });
    await ServerModel.create({
      name: "a",
      projectKey: "proj",
      identifier: "a",
      runtime: "minecraft",
      image: "x",
      tag: "latest",
      port: 25001,
      memory: 1024,
      host: nodeId,
      route: { name: "a" },
      routeKey: `${nodeId}:a`,
    });
    const refused = await call(PATCH, `/api/nodes/${nodeId}`, "PATCH", MANAGE, { playersDomain: "" }, p);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "ROUTED_SERVERS", count: 1 });

    // A changed domain gives each routed server of the node a new address: the dialog says how many.
    const changed = await call(PATCH, `/api/nodes/${nodeId}`, "PATCH", MANAGE, { playersDomain: "n2.example.com" }, p);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ changedAddresses: 1 });
    // Without the domain, nothing to tell.
    const other = await call(PATCH, `/api/nodes/${nodeId}`, "PATCH", MANAGE, { address: "play.example.com" }, p);
    expect(other.status).toBe(204);
  });

  it("POST /api/nodes/<id>/router/restart calls routing.restartRouter once", async () => {
    await NodeModel.updateOne({ _id: nodeId }, { playersDomain: "n1.example.com" });
    const restart = vi.fn(nodeHost.routing.status);
    nodeHost.routing.restartRouter = restart;
    const { POST } = await import("@/app/api/nodes/[id]/router/restart/route");
    const res = await call(POST, `/api/nodes/${nodeId}/router/restart`, "POST", MANAGE, undefined, { id: nodeId });
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("state");
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("POST /api/admin/routing/dns-check answers the check, and refuses what is no domain", async () => {
    const { POST } = await import("@/app/api/admin/routing/dns-check/route");
    const ok = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain: "MC.example.com", address: "1.2.3.4" });
    expect(await ok.json()).toMatchObject({ result: "ok", ips: ["1.2.3.4"] });
    const bad = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain: "nonsense", address: null });
    expect(bad.status).toBe(400);
  });

  it("POST /api/admin/routing/dns-check takes an address only as a node's address is taken", async () => {
    const { POST } = await import("@/app/api/admin/routing/dns-check/route");
    const { checkDns } = await import("@/lib/routing/dns-check");
    vi.mocked(checkDns).mockClear();
    const { forgetDnsCheckTurns } = await import("@/lib/routing/dns-check-limit");
    for (const address of ["play.example.com", "203.0.113.5", "2001:db8::1"]) {
      forgetDnsCheckTurns();
      const ok = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain: "mc.example.com", address });
      expect(ok.status).toBe(200);
    }
    for (const address of ["intranet_db", "a b", "http://x", "-bad.example.com", "x".repeat(254)]) {
      forgetDnsCheckTurns();
      const refused = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain: "mc.example.com", address });
      expect(refused.status).toBe(400);
    }
    expect(checkDns).toHaveBeenCalledTimes(3);
  });

  it("POST /api/admin/routing/dns-check refuses an internal domain or address (400) and looks nothing up", async () => {
    const { POST } = await import("@/app/api/admin/routing/dns-check/route");
    const { checkDns } = await import("@/lib/routing/dns-check");
    const { forgetDnsCheckTurns } = await import("@/lib/routing/dns-check-limit");
    vi.mocked(checkDns).mockClear();
    for (const domain of ["db.localhost", "svc.cluster.local", "metadata.google.internal", "nas.lan", "box.home.arpa", "wiki.intranet", "mail.corp", "127.0.0.0x1"]) {
      forgetDnsCheckTurns();
      const refused = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain, address: null });
      expect(refused.status, domain).toBe(400);
      expect(await refused.json(), domain).toMatchObject({ code: "DOMAIN_INTERNAL" });
    }
    for (const address of ["localhost", "nas.lan", "aethera-app"]) {
      forgetDnsCheckTurns();
      const refused = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain: "mc.example.com", address });
      expect(refused.status, address).toBe(400);
      expect(await refused.json(), address).toMatchObject({ code: "ADDRESS_INTERNAL" });
    }
    expect(checkDns).not.toHaveBeenCalled();
  });

  it("POST /api/admin/routing/dns-check answers a user 5 times a minute, then 429 DNS_CHECK_LIMIT; another user is not counted with them", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z"), toFake: ["Date"] });
    try {
      const { POST } = await import("@/app/api/admin/routing/dns-check/route");
      const { checkDns } = await import("@/lib/routing/dns-check");
      vi.mocked(checkDns).mockClear();
      const body = { domain: "mc.example.com", address: null };
      for (let i = 0; i < 5; i += 1) {
        expect((await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, body)).status).toBe(200);
      }
      const limited = await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, body);
      expect(limited.status).toBe(429);
      expect(await limited.json()).toMatchObject({ code: "DNS_CHECK_LIMIT" });
      expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(checkDns).toHaveBeenCalledTimes(5);

      // A refused call counts too: no lookup without a turn.
      vi.setSystemTime(new Date("2026-12-14T12:00:30Z"));
      expect((await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, { domain: "nonsense" })).status).toBe(429);

      // Another admin has turns of their own.
      await UserModel.collection.insertOne({
        _id: OTHER,
        username: "second-admin",
        email: "second-admin@test.com",
        passwordHash: "x",
        roles: [],
        permissions: MANAGE,
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).catch(() => UserModel.updateOne({ _id: OTHER }, { $set: { permissions: MANAGE } }));
      const { token } = await signAccessToken(OTHER.toString(), []);
      const other = await POST(
        new NextRequest("http://localhost/api/admin/routing/dns-check", {
          method: "POST",
          headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        ctx(),
      );
      expect(other.status).toBe(200);

      // A minute after the first: a turn again.
      vi.setSystemTime(new Date("2026-12-14T12:01:00.001Z"));
      expect((await call(POST, "/api/admin/routing/dns-check", "POST", MANAGE, body)).status).toBe(200);
      expect(checkDns).toHaveBeenCalledTimes(7);
    } finally {
      await UserModel.updateOne({ _id: OTHER }, { $set: { permissions: NOT_MANAGE } });
      vi.useRealTimers();
    }
  });

  it("POST /api/admin/routing/preview says how many servers a domain change gives a new address, and saves nothing", async () => {
    const { POST } = await import("@/app/api/admin/routing/preview/route");
    await NodeModel.updateOne({ _id: nodeId }, { playersDomain: "n1.example.com" });
    await ServerModel.create({
      name: "a",
      projectKey: "proj",
      identifier: "a",
      runtime: "minecraft",
      image: "x",
      tag: "latest",
      port: 25001,
      memory: 1024,
      host: nodeId,
      route: { name: "a" },
      routeKey: `${nodeId}:a`,
    });
    const ask = (body: unknown) => call(POST, "/api/admin/routing/preview", "POST", MANAGE, body);

    const changed = await ask({ host: nodeId, playersDomain: "N2.example.com" });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ domain: "n2.example.com", changedAddresses: 1 });
    // Only asked: the node keeps its domain, and nothing is sent to it.
    expect((await NodeModel.findById(nodeId).lean())?.playersDomain).toBe("n1.example.com");
    expect(nodeHost.routing.applied).toHaveLength(0);

    // The same domain changes no address.
    expect(await (await ask({ host: nodeId, playersDomain: "n1.example.com" })).json()).toEqual({
      domain: "n1.example.com",
      changedAddresses: 0,
    });

    // What the save refuses, the preview refuses alike.
    const clearing = await ask({ host: nodeId, playersDomain: "" });
    expect(clearing.status).toBe(409);
    expect(await clearing.json()).toMatchObject({ code: "ROUTED_SERVERS", count: 1 });
    const bad = await ask({ host: nodeId, playersDomain: "nonsense" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "DOMAIN_INVALID" });
    await SystemSettingsModel.updateOne({ key: "system" }, { playersDomain: "mc.example.com" }, { upsert: true });
    const taken = await ask({ host: nodeId, playersDomain: "a.mc.example.com" });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ code: "DOMAIN_TAKEN" });

    // A host that is neither this machine nor a live node.
    expect((await ask({ host: new mongoose.Types.ObjectId().toString(), playersDomain: "x.example.com" })).status).toBe(404);
    expect((await ask({ host: "not-a-host", playersDomain: "x.example.com" })).status).toBe(404);
    expect((await ask({ playersDomain: "x.example.com" })).status).toBe(400);
  });

  it("POST /api/admin/routing/preview answers for this machine too", async () => {
    const { POST } = await import("@/app/api/admin/routing/preview/route");
    const res = await call(POST, "/api/admin/routing/preview", "POST", MANAGE, { host: "local", playersDomain: "mc.example.com" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ domain: "mc.example.com", changedAddresses: 0 });
    expect(await SystemSettingsModel.countDocuments({ playersDomain: { $type: "string" } })).toBe(0);

    process.env.AETHERA_LOCAL_HOST = "off";
    const off = await call(POST, "/api/admin/routing/preview", "POST", MANAGE, { host: "local", playersDomain: "mc.example.com" });
    expect(off.status).toBe(409);
    expect(await off.json()).toMatchObject({ code: "LOCAL_HOST_OFF" });
  });
});
