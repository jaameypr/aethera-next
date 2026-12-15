import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { generateKeyPair, signBytes, type KeyPair } from "@/host/protocol/keys";
import { sha256Hex } from "@/host/protocol/codec";
import { statement } from "@/host/protocol/messages";
import { HttpError } from "@/lib/api/errors";

// Adding a CloudNet node, and its enrollment: the install token is bound to
// the node's role (and its network), and only a runner of that role enrolls
// with it. A runner of the other role is refused and told why; the token
// stays good for the right runner (the admin ran the wrong installer).

let mongo: MongoMemoryServer;
let nodes: typeof import("@/lib/nodes/node.service");
let setup: typeof import("@/lib/nodes/setup");
let limits: typeof import("@/lib/nodes/limits");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RoleModel: typeof import("@/lib/db/models/role").RoleModel;
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
let enrollRoute: Handler;

const admin = new mongoose.Types.ObjectId().toString();
const SHA_A = "a".repeat(64);
const SHA_B = "0123456789abcdef".repeat(4);
const envBefore = process.env.AETHERA_CLOUDNET_RUNNER;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  await (await import("@/lib/db/connection")).connectDB();
  nodes = await import("@/lib/nodes/node.service");
  setup = await import("@/lib/nodes/setup");
  limits = await import("@/lib/nodes/limits");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  RoleModel = (await import("@/lib/db/models/role")).RoleModel;
  await NodeModel.syncIndexes();
  await NetworkModel.syncIndexes();
  await InstallTokenModel.syncIndexes();
  enrollRoute = (await import("@/app/api/runner/enroll/route")).POST as Handler;
});

afterAll(async () => {
  if (envBefore === undefined) delete process.env.AETHERA_CLOUDNET_RUNNER;
  else process.env.AETHERA_CLOUDNET_RUNNER = envBefore;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await NetworkModel.deleteMany({});
  await InstallTokenModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  // Who adds the nodes: owns the networks, and holds nodes.manage. A token is good while that stays so.
  await UserModel.deleteMany({});
  await RoleModel.deleteMany({});
  await makeAccount(admin, "admin");
  limits.resetRateLimits();
});

afterEach(() => {
  delete process.env.AETHERA_CLOUDNET_RUNNER;
});

function makeAccount(id: string, username: string) {
  return UserModel.create({
    _id: id,
    username,
    email: `${username}@test.com`,
    passwordHash: "x",
    roles: [],
    permissions: [{ name: "nodes.manage", allow: true }],
  });
}

let ip = 0;
function enrollBody(token: string, key: KeyPair, role?: "servers" | "cloudnet") {
  return {
    token,
    publicKey: key.publicKey,
    proof: signBytes(key.privateKeyPem, statement("enroll", sha256Hex(token), key.publicKey)),
    runnerVersion: "1.4.0",
    ...(role ? { role } : {}),
  };
}

async function enroll(token: string, role?: "servers" | "cloudnet", key = generateKeyPair()) {
  const res = await enrollRoute(
    new NextRequest("https://panel.example.com/api/runner/enroll", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `10.1.0.${(ip++ % 250) + 1}` },
      body: JSON.stringify(enrollBody(token, key, role)),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const refusals = () =>
  ProjectLogModel.find({ action: "NODE_ENROLL_REFUSED" })
    .lean()
    .then((logs) => logs.map((l) => l.details));

async function status(p: Promise<unknown>): Promise<{ status: number; message: string }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return { status: err.statusCode, message: err.message };
    throw err;
  }
  return { status: 0, message: "" };
}

/** The code of a refusal, which the "Add node" dialog says in the user's language. */
async function refusal(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return err.code;
    throw err;
  }
  return undefined;
}

const cloudnet = (network: { id: string }) => ({ role: "cloudnet" as const, network });

/**
 * A CloudNet node's kind in the network of this key, made the first time it
 * is named: networks are made on their own, and a node joins one by its id (#57).
 */
async function net(name: string, key: string) {
  const found = await NetworkModel.findOne({ key }).select("_id").lean();
  if (found) return cloudnet({ id: found._id.toString() });
  const { createNetwork } = await import("@/lib/networks/network.service");
  return cloudnet({ id: (await createNetwork(name, key, admin)).id });
}

describe("adding a CloudNet node", () => {
  it("binds node and token to role and network", async () => {
    const added = await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    expect(added.role).toBe("cloudnet");
    const network = await NetworkModel.findOne({ key: "main" }).lean();
    expect(added.networkId).toBe(network?._id.toString());
    const node = await NodeModel.findById(added.nodeId).lean();
    expect(node).toMatchObject({ name: "lobby-1", state: "pending", role: "cloudnet" });
    expect(node?.network?.toString()).toBe(added.networkId);
    const token = await InstallTokenModel.findOne({ tokenHash: sha256Hex(added.token) }).lean();
    expect(token).toMatchObject({ role: "cloudnet" });
    expect(token?.network?.toString()).toBe(added.networkId);
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_CREATED" })).toBe(1);
  });

  it("joins a free network it is given", async () => {
    const { createNetwork } = await import("@/lib/networks/network.service");
    const net = await createNetwork("Main", "main", admin);
    const added = await nodes.addNode("lobby-1", admin, cloudnet({ id: net.id }));
    expect(added.networkId).toBe(net.id);
    // The same pending node again: a new token, in the same network.
    const again = await nodes.addNode("lobby-1", admin, cloudnet({ id: net.id }));
    expect(again.nodeId).toBe(added.nodeId);
    expect(await InstallTokenModel.countDocuments({ expiresAt: { $gt: new Date() } })).toBe(1);
  });

  it("takes more nodes into a network, up to 16, the revoked ones included", async () => {
    const first = await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    const into = cloudnet({ id: first.networkId! });
    for (let i = 2; i <= 16; i++) expect((await nodes.addNode(`lobby-${i}`, admin, into)).networkId).toBe(first.networkId);
    await NodeModel.updateOne({ name: "lobby-2" }, { $set: { state: "revoked" } });
    expect(await status(nodes.addNode("lobby-17", admin, into))).toEqual({ status: 409, message: "A network has at most 16 nodes" });
    expect(await refusal(nodes.addNode("lobby-17", admin, into))).toBe("NETWORK_FULL");
    // One that waits for its install still gets a new command.
    expect((await nodes.addNode("lobby-3", admin, into)).nodeName).toBe("lobby-3");
    await NodeModel.updateOne({ name: "lobby-2" }, { $set: { state: "removed" } });
    expect((await nodes.addNode("lobby-17", admin, into)).nodeName).toBe("lobby-17");
  });

  it("leaves the network alone when the node cannot be made (B-M-1)", async () => {
    const main = await net("Main", "main");
    // A second add of the same name, at the same time: the name's index refuses this one.
    const race = Object.assign(new Error("E11000 duplicate key error"), { code: 11000, keyPattern: { name: 1 } });
    const create = vi.spyOn(NodeModel, "create").mockRejectedValueOnce(race);
    try {
      expect(await refusal(nodes.addNode("lobby-1", admin, main))).toBe("NODE_BEING_ADDED");
    } finally {
      create.mockRestore();
    }
    expect(await NodeModel.countDocuments()).toBe(0);
    expect(await NetworkModel.exists({ _id: main.network.id })).toBeTruthy();

    const failing = vi.spyOn(NodeModel, "create").mockRejectedValueOnce(new Error("The database went away"));
    try {
      await expect(nodes.addNode("lobby-2", admin, main)).rejects.toThrow("The database went away");
    } finally {
      failing.mockRestore();
    }
    expect(await NetworkModel.exists({ _id: main.network.id })).toBeTruthy();
  });

  it("refuses a network it does not know, and a network named by anything but its id, and leaves nothing", async () => {
    expect((await status(nodes.addNode("lobby-1", admin, cloudnet({ id: new mongoose.Types.ObjectId().toString() })))).status).toBe(404);
    for (const network of [{ name: "Main", key: "main" }, { id: "nope" }, { id: (await net("Main", "main")).network.id, key: "x" }]) {
      const kind = { role: "cloudnet", network } as unknown as Parameters<typeof nodes.addNode>[2];
      expect((await status(nodes.addNode("lobby-1", admin, kind))).status).toBe(400);
    }
    expect(await NodeModel.countDocuments()).toBe(0);
    expect(await NetworkModel.countDocuments()).toBe(1);
  });

  it("refuses a name that waits for its install with the other role", async () => {
    await nodes.addNode("berlin", admin);
    expect(await status(nodes.addNode("berlin", admin, await net("Main", "main")))).toEqual({
      status: 409,
      message: "A node of this name waits for its install as a servers node: remove it first",
    });
    // Nothing was made for the refused one.
    expect(await NodeModel.countDocuments({ role: "cloudnet" })).toBe(0);

    await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    expect(await status(nodes.addNode("lobby-1", admin))).toEqual({
      status: 409,
      message: "A node of this name waits for its install as a cloudnet node: remove it first",
    });
    expect(await refusal(nodes.addNode("lobby-1", admin))).toBe("WAITING_OTHER_ROLE");
    expect(await refusal(nodes.addNode("berlin", admin, await net("Main", "main")))).toBe(
      "WAITING_OTHER_ROLE",
    );
  });

  it("refuses to move a waiting CloudNet node to another network", async () => {
    const added = await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    const refused = await status(nodes.addNode("lobby-1", admin, await net("Other", "other")));
    expect(refused.status).toBe(409);
    expect(await refusal(nodes.addNode("lobby-1", admin, await net("Other", "other")))).toBe("WAITING_OTHER_NETWORK");
    expect((await NodeModel.findById(added.nodeId).lean())?.network?.toString()).toBe(added.networkId);
  });

  it("adds a servers node without a role as before", async () => {
    const added = await nodes.addNode("berlin", admin);
    expect(added).toMatchObject({ role: "servers", networkId: null });
    expect((await InstallTokenModel.findOne().lean())?.role).toBe("servers");
  });

  it("takes a waiting node from before roles as a servers node (H4)", async () => {
    const { insertedId } = await NodeModel.collection.insertOne({
      name: "old",
      state: "pending",
      createdBy: new mongoose.Types.ObjectId(admin),
      createdAt: new Date(),
      allowedProjects: null,
    });
    const added = await nodes.addNode("old", admin);
    expect(added.nodeId).toBe(insertedId.toString());
    expect((await status(nodes.addNode("old", admin, await net("Main", "main")))).status).toBe(409);
  });
});

describe("enrolling with a token bound to a role", () => {
  it("enrolls a CloudNet runner with a CloudNet token: its node is a CloudNet node in its network", async () => {
    const added = await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    const { status: code, body } = await enroll(added.token, "cloudnet");
    expect(code).toBe(200);
    expect(body).toMatchObject({ nodeId: added.nodeId, nodeName: "lobby-1", role: "cloudnet" });
    const node = await NodeModel.findById(added.nodeId).lean();
    expect(node).toMatchObject({ state: "active", role: "cloudnet" });
    expect(node?.network?.toString()).toBe(added.networkId);
  });

  it("refuses a servers runner with a CloudNet token, tells it why, and keeps the token for the right runner", async () => {
    const added = await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    const wrong = await enroll(added.token);
    expect(wrong).toEqual({ status: 403, body: { error: "This token is for a cloudnet node" } });
    expect(await refusals()).toEqual([
      expect.objectContaining({ nodeId: added.nodeId, nodeName: "lobby-1", reason: "role", by: "runner" }),
    ]);
    expect((await InstallTokenModel.findOne().lean())?.usedAt).toBeUndefined();
    expect((await NodeModel.findById(added.nodeId).lean())?.state).toBe("pending");

    expect((await enroll(added.token, "cloudnet")).status).toBe(200);
  });

  it("refuses a CloudNet runner with a servers token, and keeps the token", async () => {
    const added = await nodes.addNode("berlin", admin);
    expect(await enroll(added.token, "cloudnet")).toEqual({
      status: 403,
      body: { error: "This token is for a servers node" },
    });
    expect((await refusals())[0]).toMatchObject({ reason: "role" });
    expect((await enroll(added.token, "servers")).status).toBe(200);
    expect((await NodeModel.findById(added.nodeId).lean())?.role).toBe("servers");
  });

  it("takes a token from before roles as one for a servers node (H4)", async () => {
    const node = await NodeModel.collection.insertOne({
      name: "old",
      state: "pending",
      createdBy: new mongoose.Types.ObjectId(admin),
      createdAt: new Date(),
      allowedProjects: null,
    });
    // A token as the panel makes them: 32 bytes, base64url.
    const token = Buffer.alloc(32, 7).toString("base64url");
    await InstallTokenModel.collection.insertOne({
      tokenHash: sha256Hex(token),
      node: node.insertedId,
      nodeName: "old",
      createdBy: new mongoose.Types.ObjectId(admin),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await enroll(token, "cloudnet")).status).toBe(403);
    expect((await refusals())[0]).toMatchObject({ reason: "role" });
    expect((await enroll(token)).status).toBe(200);
  });

  it("keeps the reasons of a used and of an expired token, whatever the runner's role", async () => {
    const used = await nodes.addNode("lobby-1", admin, await net("Main", "main"));
    expect((await enroll(used.token, "cloudnet")).status).toBe(200);
    expect(await enroll(used.token, "cloudnet")).toEqual({ status: 403, body: { error: "Enrollment refused" } });
    expect((await enroll(used.token)).status).toBe(403);

    const late = await nodes.addNode("lobby-2", admin, await net("Other", "other"));
    await InstallTokenModel.updateOne({ tokenHash: sha256Hex(late.token) }, { expiresAt: new Date(Date.now() - 1000) });
    expect(await enroll(late.token, "cloudnet")).toEqual({ status: 403, body: { error: "Enrollment refused" } });
    expect((await enroll(late.token)).status).toBe(403);

    expect((await refusals()).map((d) => d.reason)).toEqual(["used", "used", "expired", "expired"]);
  });
});

describe("a CloudNet token whose maker may no longer add nodes there", () => {
  const maker = new mongoose.Types.ObjectId().toString();

  /** A node added by a member of the network who holds nodes.manage, with its token. */
  async function addedByMember() {
    const kind = await net("Main", "main");
    await makeAccount(maker, "maker");
    await NetworkModel.updateOne(
      { _id: kind.network.id },
      { $set: { members: [{ userId: maker, role: "viewer", addedAt: new Date() }] } },
    );
    return { network: kind.network.id, added: await nodes.addNode("lobby-1", maker, kind) };
  }

  it("is good while the maker is a member with nodes.manage", async () => {
    const { added } = await addedByMember();
    expect((await enroll(added.token, "cloudnet")).status).toBe(200);
  });

  it.each([
    ["left the network", (network: string) => NetworkModel.updateOne({ _id: network }, { $set: { members: [] } })],
    ["lost nodes.manage", () => UserModel.updateOne({ _id: maker }, { $set: { permissions: [] } })],
    ["was disabled", () => UserModel.updateOne({ _id: maker }, { $set: { enabled: false } })],
    ["was deleted", () => UserModel.deleteOne({ _id: maker })],
  ])("is refused when the maker %s, and the node stays pending", async (_what, lose) => {
    const { network, added } = await addedByMember();
    await lose(network);
    const refused = await enroll(added.token, "cloudnet");
    // The runner is told no more than for any other refusal.
    expect(refused).toEqual({ status: 403, body: { error: "Enrollment refused" } });
    expect(await refusals()).toEqual([expect.objectContaining({ nodeId: added.nodeId, reason: "maker", by: "runner" })]);
    expect(await NodeModel.findById(added.nodeId).lean()).toMatchObject({ state: "pending" });
    expect(await ProjectLogModel.countDocuments({ action: "NODE_ADDED" })).toBe(0);
    // It does not come back with the right: the token is used up.
    expect((await InstallTokenModel.findOne({ tokenHash: sha256Hex(added.token) }).lean())?.usedAt).toBeInstanceOf(Date);
    // Someone who may gets a new command for the same node.
    const again = await nodes.addNode("lobby-1", admin, cloudnet({ id: network }));
    expect(again.nodeId).toBe(added.nodeId);
    expect((await enroll(again.token, "cloudnet")).status).toBe(200);
  });

});

describe("a servers token whose maker may no longer add nodes", () => {
  const maker = new mongoose.Types.ObjectId().toString();

  it("is good while the maker holds nodes.manage, also from a role, and needs no network", async () => {
    await makeAccount(maker, "maker");
    expect((await enroll((await nodes.addNode("berlin", maker)).token, "servers")).status).toBe(200);
    await UserModel.updateOne({ _id: maker }, { $set: { permissions: [], roles: ["keepers"] } });
    await RoleModel.create({ name: "keepers", permissions: [{ name: "nodes.manage", allow: true }] });
    expect((await enroll((await nodes.addNode("hamburg", maker)).token, "servers")).status).toBe(200);
  });

  it.each([
    ["lost nodes.manage", () => UserModel.updateOne({ _id: maker }, { $set: { permissions: [] } })],
    ["was disabled", () => UserModel.updateOne({ _id: maker }, { $set: { enabled: false } })],
    ["was deleted", () => UserModel.deleteOne({ _id: maker })],
  ])("is refused when the maker %s, and the node stays pending", async (_what, lose) => {
    await makeAccount(maker, "maker");
    const added = await nodes.addNode("berlin", maker);
    await lose();
    expect(await enroll(added.token, "servers")).toEqual({ status: 403, body: { error: "Enrollment refused" } });
    expect(await refusals()).toEqual([expect.objectContaining({ nodeId: added.nodeId, reason: "maker", by: "runner" })]);
    expect(await NodeModel.findById(added.nodeId).lean()).toMatchObject({ state: "pending" });
    expect(await ProjectLogModel.countDocuments({ action: "NODE_ADDED" })).toBe(0);
    // Used up; someone who may gets a new command for the same node.
    expect((await InstallTokenModel.findOne({ tokenHash: sha256Hex(added.token) }).lean())?.usedAt).toBeInstanceOf(Date);
    const again = await nodes.addNode("berlin", admin);
    expect(again.nodeId).toBe(added.nodeId);
    expect((await enroll(again.token, "servers")).status).toBe(200);
  });
});

describe("the CloudNet runner a panel installs", () => {
  it("is read from AETHERA_CLOUDNET_RUNNER", () => {
    process.env.AETHERA_CLOUDNET_RUNNER = `1.4.0 ${SHA_A} ${SHA_B}`;
    expect(setup.cloudnetRunner()).toEqual({ version: "1.4.0", sha256: { amd64: SHA_A, arm64: SHA_B } });
    process.env.AETHERA_CLOUDNET_RUNNER = `1.4.0-rc.1 ${SHA_A} ${SHA_B}\n`;
    expect(setup.cloudnetRunner()?.version).toBe("1.4.0-rc.1");
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["a short sha", `1.4.0 ${SHA_A.slice(1)} ${SHA_B}`],
    ["an upper-case sha", `1.4.0 ${SHA_A.toUpperCase()} ${SHA_B}`],
    ["three words that are not a pin", "release with words"],
    ["two words", `1.4.0 ${SHA_A}`],
    ["four words", `1.4.0 ${SHA_A} ${SHA_B} ${SHA_A}`],
    ["a version that is not one", `v1.4 ${SHA_A} ${SHA_B}`],
    // As the runner reports its own version, which the install script takes: no longer.
    ["a version with a part of six digits", `123456.0.0 ${SHA_A} ${SHA_B}`],
    ["a version with a suffix of 41 characters", `1.4.0-${"a".repeat(41)} ${SHA_A} ${SHA_B}`],
    ["two spaces between", `1.4.0  ${SHA_A} ${SHA_B}`],
  ])("is null when it is %s", (_what, value) => {
    if (value === undefined) delete process.env.AETHERA_CLOUDNET_RUNNER;
    else process.env.AETHERA_CLOUDNET_RUNNER = value;
    expect(setup.cloudnetRunner()).toBeNull();
  });

  it("gives the CloudNet install command, with the proxy's port unless it is 25565", () => {
    const url = "https://panel.example.com";
    expect(setup.cloudnetInstallCommand(url, "TOKEN", 25565)).toBe(
      "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --token TOKEN --role cloudnet",
    );
    expect(setup.cloudnetInstallCommand(url, "TOKEN", 25570)).toBe(
      "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --token TOKEN --role cloudnet --proxy-port 25570",
    );
  });
});
