import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { RELEASE_PUBLIC_KEY_PEM } from "@/host/protocol/release";

// The admin side of nodes: list, add (an install command, shown once),
// revoke, and the install script. Every route checks nodes.manage, except
// the script, which holds no secret.

vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => ({
      ...real.getLocalHost(),
      system: {
        capacity: async () => ({
          memory: { total: 16e9, free: 8e9 },
          cores: 8,
          disk: { data: { total: 5e11, free: 2e11 }, backup: null },
        }),
      },
    }),
  };
});

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let createUser: typeof import("@/lib/services/user.service").createUser;

const IMAGE = `ghcr.io/jaameypr/aethera-runner:1.2.3@sha256:${"a".repeat(64)}`;
const env = {
  APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
  AETHERA_RUNNER_IMAGE: process.env.AETHERA_RUNNER_IMAGE,
  AETHERA_CLOUDNET_RUNNER: process.env.AETHERA_CLOUDNET_RUNNER,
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
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  createUser = (await import("@/lib/services/user.service")).createUser;
  await NodeModel.syncIndexes();
});

afterAll(async () => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await UserModel.deleteMany({});
  await NodeModel.deleteMany({});
  await InstallTokenModel.deleteMany({});
  process.env.APP_PUBLIC_URL = "https://panel.example.com";
  process.env.AETHERA_RUNNER_IMAGE = IMAGE;
  delete process.env.AETHERA_CLOUDNET_RUNNER;
});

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

const ctx = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) }) as never;

describe("the node list", () => {
  it("is refused without nodes.manage, also to another admin", async () => {
    const { GET, POST } = await import("@/app/api/nodes/route");
    const headers = await headersFor(OTHER_ADMIN);
    expect((await GET(req("/api/nodes", "GET", headers), ctx())).status).toBe(403);
    expect((await POST(req("/api/nodes", "POST", headers, { name: "n1" }), ctx())).status).toBe(403);
    expect(await NodeModel.countDocuments()).toBe(0);
  });

  it("shows the panel's own machine first, then the nodes", async () => {
    const { GET } = await import("@/app/api/nodes/route");
    await NodeModel.create({ name: "berlin", createdBy: new mongoose.Types.ObjectId() });
    const res = await GET(req("/api/nodes", "GET", await headersFor(MANAGER)), ctx());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.local).toMatchObject({ online: true, capacity: { cores: 8 } });
    expect(body.nodes.map((x: { name: string }) => x.name)).toEqual(["berlin"]);
    expect(body.setup).toEqual({ ready: true });
  });
});

describe("adding a node", () => {
  it("answers with the install command once, and stores only the token's hash", async () => {
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), { name: "berlin" }), ctx());
    expect(res.status).toBe(201);
    const body = await res.json();
    const match = /^curl -fsSL https:\/\/panel\.example\.com\/api\/nodes\/install\.sh \| sudo sh -s -- --token ([A-Za-z0-9_-]{43})$/.exec(
      body.command,
    );
    expect(match).not.toBeNull();
    const stored = JSON.stringify(await InstallTokenModel.find().lean());
    expect(stored).not.toContain(match![1]);
    expect(new Date(body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  });

  it.each([
    ["no public address", undefined, "missing"],
    ["an address without https", "http://203.0.113.5:3000", "not-https"],
  ])("refuses with %s, and says why", async (_what, url, reason) => {
    if (url === undefined) delete process.env.APP_PUBLIC_URL;
    else process.env.APP_PUBLIC_URL = url;
    const { POST, GET } = await import("@/app/api/nodes/route");
    const headers = await headersFor(MANAGER);
    const res = await POST(req("/api/nodes", "POST", headers, { name: "berlin" }), ctx());
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe(reason);
    expect(await NodeModel.countDocuments()).toBe(0);
    expect((await (await GET(req("/api/nodes", "GET", headers), ctx())).json()).setup).toEqual({
      ready: false,
      reason,
    });
  });

  it("refuses when the panel does not know its runner image by digest", async () => {
    process.env.AETHERA_RUNNER_IMAGE = "ghcr.io/jaameypr/aethera-runner:latest";
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), { name: "berlin" }), ctx());
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("no-runner-image");
  });

  it.each(["Berlin", "-x", "local", "a b", "", 7])("refuses %j as a name", async (name) => {
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), { name }), ctx());
    expect(res.status).toBe(400);
  });
});

describe("one node", () => {
  it("tells the dialog whether it came online, and is revoked only with nodes.manage", async () => {
    const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const id = node._id.toString();
    const one = await import("@/app/api/nodes/[id]/route");
    const revoke = await import("@/app/api/nodes/[id]/revoke/route");

    const manager = await headersFor(MANAGER);
    const state = await one.GET(req(`/api/nodes/${id}`, "GET", manager), ctx({ id }));
    expect(await state.json()).toEqual({ state: "active", online: false });

    const other = await headersFor(OTHER_ADMIN);
    expect((await revoke.POST(req(`/api/nodes/${id}/revoke`, "POST", other), ctx({ id }))).status).toBe(403);
    expect((await NodeModel.findById(id).lean())?.state).toBe("active");

    expect((await revoke.POST(req(`/api/nodes/${id}/revoke`, "POST", manager), ctx({ id }))).status).toBe(200);
    expect((await NodeModel.findById(id).lean())?.state).toBe("revoked");
    expect((await revoke.POST(req(`/api/nodes/${id}/revoke`, "POST", manager), ctx({ id }))).status).toBe(404);
  });
});

describe("the install script", () => {
  it("is served to anyone, carries the panel's address and the pinned image, and no secret", async () => {
    const { GET } = await import("@/app/api/nodes/install.sh/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/shellscript/);
    const script = await res.text();
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain("PANEL_URL='https://panel.example.com'");
    expect(script).toContain(`RUNNER_IMAGE='${IMAGE}'`);
    expect(script).not.toMatch(/JWT_SECRET|MONGO|PRIVATE KEY/);
  });

  it("installs a CloudNet node with the build's pinned CloudNet runner, from its release; without one, none", async () => {
    const { GET } = await import("@/app/api/nodes/install.sh/route");
    expect(await (await GET()).text()).toContain("\nCN_RUNNER_VERSION=''\n");
    process.env.AETHERA_CLOUDNET_RUNNER = `1.4.0 ${"a".repeat(64)} ${"b".repeat(64)}`;
    const script = await (await GET()).text();
    expect(script).toContain("\nCN_RUNNER_VERSION='1.4.0'\n");
    expect(script).toContain(`\nCN_RUNNER_SHA256_AMD64='${"a".repeat(64)}'\n`);
    expect(script).toContain(`\nCN_RUNNER_SHA256_ARM64='${"b".repeat(64)}'\n`);
    expect(script).toContain("\nCN_RUNNER_BASE='https://github.com/jaameypr/aethera-next/releases/download/v1.4.0'\n");
    // The runner's manifest is checked with the owner's release key, and no other.
    expect(script).toContain(`<<'AETHERA_RELEASE_KEY'\n${RELEASE_PUBLIC_KEY_PEM}AETHERA_RELEASE_KEY\n`);
    expect(script.split("-----BEGIN PUBLIC KEY-----").length - 1).toBe(1);
  });

  it("is not served while nodes cannot be added", async () => {
    process.env.APP_PUBLIC_URL = "http://panel.example.com";
    const { GET } = await import("@/app/api/nodes/install.sh/route");
    const res = await GET();
    expect(res.status).toBe(503);
  });
});

describe("updating and removing a node", () => {
  it("is refused without a session, and without nodes.manage, also to another admin", async () => {
    const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const id = node._id.toString();
    const update = await import("@/app/api/nodes/[id]/update/route");
    const updateAll = await import("@/app/api/nodes/update/route");
    const remove = await import("@/app/api/nodes/[id]/remove/route");
    const none = { "content-type": "application/json" };
    expect((await update.POST(req(`/api/nodes/${id}/update`, "POST", none), ctx({ id }))).status).toBe(401);
    expect((await remove.POST(req(`/api/nodes/${id}/remove`, "POST", none, {}), ctx({ id }))).status).toBe(401);
    const other = await headersFor(OTHER_ADMIN);
    expect((await update.POST(req(`/api/nodes/${id}/update`, "POST", other), ctx({ id }))).status).toBe(403);
    expect((await updateAll.POST(req(`/api/nodes/update`, "POST", other), ctx())).status).toBe(403);
    expect((await remove.GET(req(`/api/nodes/${id}/remove`, "GET", other), ctx({ id }))).status).toBe(403);
    expect((await remove.POST(req(`/api/nodes/${id}/remove`, "POST", other, { leaveData: true }), ctx({ id }))).status).toBe(403);
    expect((await NodeModel.findById(id).lean())?.state).toBe("active");
  });

  it("refuses to update a node that cannot be reached, and one it does not know", async () => {
    const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: new mongoose.Types.ObjectId() });
    const id = node._id.toString();
    const update = await import("@/app/api/nodes/[id]/update/route");
    const manager = await headersFor(MANAGER);
    const away = await update.POST(req(`/api/nodes/${id}/update`, "POST", manager), ctx({ id }));
    expect(away.status).toBe(409);
    expect((await away.json()).code).toBe("NODE_UNREACHABLE");
    const unknown = new mongoose.Types.ObjectId().toString();
    expect((await update.POST(req(`/api/nodes/${unknown}/update`, "POST", manager), ctx({ id: unknown }))).status).toBe(404);
  });

  it("removes a node only when nothing is left on it, or when told to leave it there", async () => {
    const node = await NodeModel.create({ name: "berlin", state: "revoked", createdBy: new mongoose.Types.ObjectId() });
    const id = node._id.toString();
    await mongoose.connection.collection("servers").insertOne({ name: "s", host: id });
    const remove = await import("@/app/api/nodes/[id]/remove/route");
    const manager = await headersFor(MANAGER);
    expect(await (await remove.GET(req(`/api/nodes/${id}/remove`, "GET", manager), ctx({ id }))).json()).toEqual({
      servers: 1,
      backups: 0,
    });
    const refused = await remove.POST(req(`/api/nodes/${id}/remove`, "POST", manager, {}), ctx({ id }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("NODE_NOT_EMPTY");
    expect((await remove.POST(req(`/api/nodes/${id}/remove`, "POST", manager, { leaveData: "yes" }), ctx({ id }))).status).toBe(400);
    const done = await remove.POST(req(`/api/nodes/${id}/remove`, "POST", manager, { leaveData: true }), ctx({ id }));
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ servers: 1, uninstall: expect.stringContaining("--uninstall") });
    expect((await NodeModel.findById(id).lean())?.state).toBe("removed");
    await mongoose.connection.collection("servers").deleteMany({});
  });
});

describe("adding a CloudNet node", () => {
  const PIN = `1.4.0 ${"a".repeat(64)} ${"b".repeat(64)}`;
  const body = (extra: Record<string, unknown> = {}) => ({
    name: "lobby-1",
    role: "cloudnet",
    network: { name: "Main", key: "main" },
    ...extra,
  });

  beforeEach(async () => {
    delete process.env.AETHERA_CLOUDNET_RUNNER;
    await mongoose.connection.collection("networks").deleteMany({});
  });

  afterAll(() => {
    delete process.env.AETHERA_CLOUDNET_RUNNER;
  });

  it("is refused with no-cloudnet-runner while the panel has no CloudNet runner, and makes nothing", async () => {
    const { POST, GET } = await import("@/app/api/nodes/route");
    const headers = await headersFor(MANAGER);
    const res = await POST(req("/api/nodes", "POST", headers, body()), ctx());
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("no-cloudnet-runner");
    expect(await NodeModel.countDocuments()).toBe(0);
    expect(await mongoose.connection.collection("networks").countDocuments()).toBe(0);
    const list = await (await GET(req("/api/nodes", "GET", headers), ctx())).json();
    expect(list.cloudnetSetup).toEqual({ ready: false, reason: "no-cloudnet-runner" });
    // Servers nodes are added as before.
    expect(list.setup).toEqual({ ready: true });
  });

  it("answers with the CloudNet install command, its proxy's port in it", async () => {
    process.env.AETHERA_CLOUDNET_RUNNER = PIN;
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), body({ proxyPort: 25570 })), ctx());
    expect(res.status).toBe(201);
    const answer = await res.json();
    expect(answer.role).toBe("cloudnet");
    expect(answer.command).toMatch(
      /^curl -fsSL https:\/\/panel\.example\.com\/api\/nodes\/install\.sh \| sudo sh -s -- --token [A-Za-z0-9_-]{43} --role cloudnet --proxy-port 25570$/,
    );
    const node = await NodeModel.findById(answer.nodeId).lean();
    expect(node).toMatchObject({ role: "cloudnet", state: "pending" });
    expect(String(node?.network)).toBe(answer.networkId);
  });

  it("leaves the proxy's port out of the command when it is 25565, and needs no runner image", async () => {
    process.env.AETHERA_CLOUDNET_RUNNER = PIN;
    delete process.env.AETHERA_RUNNER_IMAGE;
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), body()), ctx());
    expect(res.status).toBe(201);
    expect((await res.json()).command).toMatch(/--role cloudnet$/);
  });

  it("is refused while the panel is not on https", async () => {
    process.env.AETHERA_CLOUDNET_RUNNER = PIN;
    process.env.APP_PUBLIC_URL = "http://panel.example.com";
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), body()), ctx());
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("not-https");
  });

  it.each([
    ["a port below 1024", { proxyPort: 1023 }],
    ["CloudNet's node port", { proxyPort: 1410 }],
    ["CloudNet's REST port", { proxyPort: 2812 }],
    ["WireGuard's port", { proxyPort: 51820 }],
    ["a port above 65535", { proxyPort: 65536 }],
    ["a port as text", { proxyPort: "25570" }],
    ["a port that is not whole", { proxyPort: 25570.5 }],
    ["a role that is not one", { role: "proxy" }],
    ["no network", { network: undefined }],
    ["a network of the wrong shape", { network: { id: "x", name: "Main" } }],
    ["a network key the panel would refuse", { network: { name: "Main", key: "Main Net" } }],
  ])("refuses %s with 400", async (_what, extra) => {
    process.env.AETHERA_CLOUDNET_RUNNER = PIN;
    const { POST } = await import("@/app/api/nodes/route");
    const res = await POST(req("/api/nodes", "POST", await headersFor(MANAGER), body(extra)), ctx());
    expect(res.status).toBe(400);
    expect(await NodeModel.countDocuments()).toBe(0);
  });

  it("refuses a network or a proxy port for a servers node", async () => {
    const { POST } = await import("@/app/api/nodes/route");
    const headers = await headersFor(MANAGER);
    for (const extra of [{ network: { name: "Main", key: "main" } }, { proxyPort: 25570 }]) {
      const res = await POST(req("/api/nodes", "POST", headers, { name: "berlin", ...extra }), ctx());
      expect(res.status).toBe(400);
    }
    expect(await NodeModel.countDocuments()).toBe(0);
  });

  it("lists the networks a new CloudNet node may join, and says whether CloudNet nodes can be added", async () => {
    process.env.AETHERA_CLOUDNET_RUNNER = PIN;
    const { POST, GET } = await import("@/app/api/nodes/route");
    const headers = await headersFor(MANAGER);
    await POST(req("/api/nodes", "POST", headers, body()), ctx());
    const { createNetwork } = await import("@/lib/networks/network.service");
    const free = await createNetwork("Spare", "spare", new mongoose.Types.ObjectId().toString());
    const list = await (await GET(req("/api/nodes", "GET", headers), ctx())).json();
    expect(list.cloudnetSetup).toEqual({ ready: true });
    expect(list.networks).toEqual([free]);
    // The network the waiting node holds, by its name: added again, it keeps it.
    const main = await mongoose.connection.collection("networks").findOne({ key: "main" });
    expect(list.waitingNetworks).toEqual([{ id: main!._id.toString(), name: "Main", key: "main", nodeName: "lobby-1" }]);
    // Added again by its name and that network: a new command for the same node.
    const again = await POST(req("/api/nodes", "POST", headers, body({ network: { id: main!._id.toString() } })), ctx());
    expect(again.status).toBe(201);
    expect(await NodeModel.countDocuments({ name: "lobby-1" })).toBe(1);
    // An enrolled node waits no more.
    await NodeModel.updateOne({ name: "lobby-1" }, { $set: { state: "active" } });
    expect((await (await GET(req("/api/nodes", "GET", headers), ctx())).json()).waitingNetworks).toEqual([]);
  });
});

describe("the node list's roles", () => {
  it("says each node's role, a CloudNet node's network and CloudNet version, and a node from before roles is a servers node", async () => {
    process.env.AETHERA_CLOUDNET_RUNNER = `1.4.0 ${"a".repeat(64)} ${"b".repeat(64)}`;
    try {
      // The tests before may have left a network keyed "main".
      await mongoose.connection.collection("networks").deleteMany({});
      const { POST, GET } = await import("@/app/api/nodes/route");
      const headers = await headersFor(MANAGER);
      const res = await POST(
        req("/api/nodes", "POST", headers, { name: "lobby", role: "cloudnet", network: { name: "Main", key: "main" } }),
        ctx(),
      );
      expect(res.status).toBe(201);
      const added = await res.json();
      await NodeModel.updateOne({ _id: added.nodeId }, { $set: { cloudnetVersion: "4.0.0-RC17" } });
      await NodeModel.collection.insertOne({
        name: "old",
        state: "pending",
        createdBy: new mongoose.Types.ObjectId(),
        createdAt: new Date(),
        allowedProjects: null,
      });
      const list = await (await GET(req("/api/nodes", "GET", headers), ctx())).json();
      const byName = Object.fromEntries(list.nodes.map((n: { name: string }) => [n.name, n]));
      expect(byName.lobby).toMatchObject({
        role: "cloudnet",
        network: { id: added.networkId, name: "Main", key: "main" },
        cloudnetVersion: "4.0.0-RC17",
      });
      expect(byName.old).toMatchObject({ role: "servers", network: null, cloudnetVersion: null });
      // What updates each role's runner by hand on its node.
      expect(list.updateCommand).toMatch(/\/api\/nodes\/install\.sh \| sudo sh -s -- --update$/);
      expect(list.cloudnetUpdateCommand).toMatch(/\/api\/nodes\/install\.sh \| sudo sh -s -- --role cloudnet --update$/);
      process.env.AETHERA_CLOUDNET_RUNNER = "";
      expect((await (await GET(req("/api/nodes", "GET", headers), ctx())).json()).cloudnetUpdateCommand).toBeNull();
    } finally {
      delete process.env.AETHERA_CLOUDNET_RUNNER;
      await mongoose.connection.collection("networks").deleteMany({});
    }
  });
});
