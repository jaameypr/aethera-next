import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { HostError } from "@/host/errors";
import { FIREWALL_PROTOCOL, ROUTING_PROTOCOL } from "@/host/protocol/messages";
import type { FirewallState } from "@/host/types";
import { fakeHost } from "./harness/fake-host";

// The node page's view of a node's firewall: what its sync applied last, asked
// of a runner that speaks protocol 4. The panel's machine has none, and a
// node that cannot say it (offline, an older runner) is not asked at all.

const hosts = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const online = vi.hoisted(() => ({ ids: new Set<string>() }));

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
  sendOrder: vi.fn(async () => {
    throw new Error("no order goes out in this test");
  }),
}));

let mongo: MongoMemoryServer;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let firewallView: typeof import("@/lib/nodes/firewall.service").firewallView;
let runners: typeof import("@/lib/nodes/runner-support");

const ADMIN = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
const MANAGE = [{ name: "nodes.manage", allow: true }];
const NOT_MANAGE = [{ name: "admin.users", allow: true }];

const STATE: FirewallState = {
  on: true,
  ports: [
    { port: 25565, proto: "tcp" },
    { port: 19132, proto: "udp" },
  ],
  sshPorts: [22],
  appliedAt: "2026-12-13T10:00:00Z",
  error: null,
};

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
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  firewallView = (await import("@/lib/nodes/firewall.service")).firewallView;
  runners = await import("@/lib/nodes/runner-support");
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await NodeModel.deleteMany({});
  runners.forgetRunners();
  hosts.byId.clear();
  online.ids.clear();
  local = fakeHost("local");
  local.firewall.state = STATE;
  hosts.byId.set("local", local.host);
  nodeHost = fakeHost("berlin");
  nodeHost.firewall.state = STATE;
  const node = await NodeModel.create({ name: "berlin", state: "active", createdBy: ADMIN, runnerProtocol: FIREWALL_PROTOCOL });
  nodeId = node._id.toString();
  hosts.byId.set(nodeId, nodeHost.host);
  online.ids.add(nodeId);
  runners.noteRunner(nodeId, { version: "1.4.0", protocol: FIREWALL_PROTOCOL });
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
  return { cookie: `access_token=${token}` } as Record<string, string>;
}

async function getFirewall(id: string, permissions: { name: string; allow: boolean }[]) {
  const route = await import("@/app/api/nodes/[id]/firewall/route");
  const req = new NextRequest(`http://localhost/api/nodes/${id}/firewall`, { headers: await headersFor(permissions) });
  return route.GET(req, { params: Promise.resolve({ id }) } as never);
}

describe("the node page's view of a node's firewall", () => {
  it("asks a node whose runner speaks protocol 4 and answers its state", async () => {
    const asked = vi.spyOn(nodeHost.firewall, "status");

    expect(await firewallView(nodeId)).toEqual({ state: STATE });
    expect(asked).toHaveBeenCalledTimes(1);

    const res = await getFirewall(nodeId, MANAGE);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ state: STATE });
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("answers null for the panel's machine, an offline node, and a runner of protocol 3, and sends no order then", async () => {
    const askedLocal = vi.spyOn(local.firewall, "status");
    const askedNode = vi.spyOn(nodeHost.firewall, "status");

    expect(await firewallView("local")).toEqual({ state: null });

    online.ids.delete(nodeId);
    expect(await firewallView(nodeId)).toEqual({ state: null });
    online.ids.add(nodeId);

    runners.noteRunner(nodeId, { version: "1.3.0", protocol: ROUTING_PROTOCOL });
    expect(await firewallView(nodeId)).toEqual({ state: null });
    runners.noteRunner(nodeId, { version: "1.4.0", protocol: FIREWALL_PROTOCOL });

    await NodeModel.updateOne({ _id: nodeId }, { $set: { state: "pending" } });
    expect(await firewallView(nodeId)).toEqual({ state: null });

    expect(askedLocal).not.toHaveBeenCalled();
    expect(askedNode).not.toHaveBeenCalled();
  });

  it("answers null for a CloudNet node, whose firewall is its install's, and sends no order", async () => {
    const asked = vi.spyOn(nodeHost.firewall, "status");
    // The role is set when a node is made and never changed: put it on the stored record as one would be.
    await NodeModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(nodeId) },
      { $set: { role: "cloudnet", network: new mongoose.Types.ObjectId() } },
    );
    expect(await firewallView(nodeId)).toEqual({ state: null });
    const res = await getFirewall(nodeId, MANAGE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: null });
    expect(asked).not.toHaveBeenCalled();
  });

  it("answers 404 for a node that does not exist, as /router does: revoked and removed ones too", async () => {
    const asked = vi.spyOn(nodeHost.firewall, "status");
    await expect(firewallView(new mongoose.Types.ObjectId().toString())).rejects.toMatchObject({ statusCode: 404 });
    await expect(firewallView("not-a-node")).rejects.toMatchObject({ statusCode: 404 });
    expect((await getFirewall(new mongoose.Types.ObjectId().toString(), MANAGE)).status).toBe(404);
    for (const state of ["revoked", "removed"]) {
      await NodeModel.updateOne({ _id: nodeId }, { $set: { state } });
      await expect(firewallView(nodeId), state).rejects.toMatchObject({ statusCode: 404 });
    }
    expect(asked).not.toHaveBeenCalled();
  });

  it("answers null and warns when the order fails", async () => {
    vi.spyOn(nodeHost.firewall, "status").mockRejectedValue(new HostError("HOST_UNREACHABLE", "The node cannot be reached"));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(await firewallView(nodeId)).toEqual({ state: null });
    expect(warned).toHaveBeenCalledTimes(1);
    expect(String(warned.mock.calls[0][0])).toContain(nodeId);
  });

  it("needs nodes.manage", async () => {
    const asked = vi.spyOn(nodeHost.firewall, "status");
    const res = await getFirewall(nodeId, NOT_MANAGE);
    expect(res.status).toBe(403);
    expect(asked).not.toHaveBeenCalled();
  });
});
