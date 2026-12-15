import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { PROTOCOL } from "@/host/protocol/messages";

// Updating a node's runner and removing a node (design 6.13). The order to
// the runner is taken here; what the runner does with it is
// host/runner-self-update.test.ts, on a real node node1.docker.test.ts.

const sent: { nodeId: string; type: string; args: Record<string, unknown> }[] = [];
let answer: (type: string) => Promise<unknown> = async () => ({ state: "updating" });

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async (nodeId: string, type: string, args: Record<string, unknown>) => {
    sent.push({ nodeId, type, args });
    return answer(type);
  }),
}));

const DIGEST_OLD = `sha256:${"1".repeat(64)}`;
const DIGEST_NEW = `sha256:${"2".repeat(64)}`;
const PANEL_IMAGE = `ghcr.io/jaameypr/aethera-runner:1.3.0@${DIGEST_NEW}`;
const OLD_IMAGE = `ghcr.io/jaameypr/aethera-runner@${DIGEST_OLD}`;
const NEW_IMAGE = `ghcr.io/jaameypr/aethera-runner@${DIGEST_NEW}`;
/** The CloudNet runner the panel pins: its version and the two executables' SHA-256s. */
const CN_PIN = { version: "1.5.0", sha256: { amd64: "a".repeat(64), arm64: "b".repeat(64) } };
const CLOUDNET_RUNNER = `${CN_PIN.version} ${CN_PIN.sha256.amd64} ${CN_PIN.sha256.arm64}`;

let mongo: MongoMemoryServer;
let updates: typeof import("@/lib/nodes/node-update.service");
let nodes: typeof import("@/lib/nodes/node.service");
let presence: typeof import("@/lib/nodes/presence");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BackupModel: typeof import("@/lib/db/models/backup").BackupModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

const admin = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.AETHERA_RUNNER_IMAGE = PANEL_IMAGE;
  process.env.AETHERA_CLOUDNET_RUNNER = CLOUDNET_RUNNER;
  process.env.APP_PUBLIC_URL = "https://panel.example.com";
  await (await import("@/lib/db/connection")).connectDB();
  updates = await import("@/lib/nodes/node-update.service");
  nodes = await import("@/lib/nodes/node.service");
  presence = await import("@/lib/nodes/presence");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BackupModel = (await import("@/lib/db/models/backup")).BackupModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  await NodeModel.syncIndexes();
});

afterAll(async () => {
  delete process.env.AETHERA_RUNNER_IMAGE;
  delete process.env.AETHERA_CLOUDNET_RUNNER;
  delete process.env.APP_PUBLIC_URL;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await ServerModel.deleteMany({});
  await BackupModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  presence.forgetAll();
  sent.length = 0;
  answer = async () => ({ state: "updating" });
});

/**
 * An active node of the record. `seen`: its runner is connected now. A node
 * that is away is never seen: the panel also reads a recent lastSeenAt as
 * connected, and a seen node's lastSeenAt is written in the background.
 */
async function activeNode(over: Record<string, unknown> = {}, { seen = true } = {}) {
  const node = await NodeModel.create({
    name: `node-${Math.random().toString(36).slice(2, 8)}`,
    state: "active",
    publicKey: `key-${Math.random()}`,
    runnerVersion: "1.2.0",
    runnerProtocol: PROTOCOL,
    runnerImage: OLD_IMAGE,
    createdBy: admin,
    ...over,
  });
  const nodeId = node._id.toString();
  if (seen) presence.touch(nodeId);
  return nodeId;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the panel serves a node's runner, as its record says", () => {
  it("asks for an update of a runner on another image, and serves none from before the protocol", async () => {
    expect(updates.recordedSupport({ runnerVersion: "0.0.0-dev", runnerProtocol: PROTOCOL, runnerImage: OLD_IMAGE })).toBe("update");
    expect(updates.recordedSupport({ runnerVersion: "0.0.0-dev", runnerProtocol: PROTOCOL, runnerImage: NEW_IMAGE })).toBe("current");
    expect(updates.recordedSupport({ runnerVersion: "1.2.0" })).toBe("too-old");
    expect(updates.recordedSupport({})).toBeNull();
  });
});

describe("the node list and server hardening", () => {
  it("gives each node what its runner said last of server hardening, null when it said nothing", async () => {
    const hardens = await activeNode({ serverHardening: true });
    const plain = await activeNode({ serverHardening: false });
    const old = await activeNode();
    const listed = new Map((await nodes.listNodes()).map((n) => [n.id, n]));
    expect(listed.get(hardens)?.serverHardening).toBe(true);
    expect(listed.get(plain)?.serverHardening).toBe(false);
    expect(listed.get(old)?.serverHardening).toBeNull();
  });

  it("gives the panel's own machine its own setting", async () => {
    const before = process.env.AETHERA_SERVER_HARDENING;
    try {
      process.env.AETHERA_SERVER_HARDENING = "true";
      expect((await nodes.localHostRow()).serverHardening).toBe(true);
      delete process.env.AETHERA_SERVER_HARDENING;
      expect((await nodes.localHostRow()).serverHardening).toBe(false);
    } finally {
      if (before === undefined) delete process.env.AETHERA_SERVER_HARDENING;
      else process.env.AETHERA_SERVER_HARDENING = before;
    }
  });
});

describe("updating a node's runner", () => {
  it("orders the panel's runner image, puts the update on record, and does not touch a server", async () => {
    const nodeId = await activeNode();
    await ServerModel.collection.insertOne({ name: "s", host: nodeId, status: "running" });
    expect(await updates.startRunnerUpdate(nodeId, admin.toString())).toEqual({ state: "updating" });
    await flush();
    expect(sent).toEqual([{ nodeId, type: "node.update", args: { image: PANEL_IMAGE } }]);
    const node = await NodeModel.findById(nodeId).lean();
    expect(node?.update).toMatchObject({ to: PANEL_IMAGE, from: OLD_IMAGE, fromVersion: "1.2.0", state: "running" });
    expect(node?.update?.by.toString()).toBe(admin.toString());
  });

  it("logs it once the runner is back with the new image", async () => {
    const nodeId = await activeNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    // The old runner answers before it is replaced: nothing happens.
    await updates.noteRunnerVersion(nodeId, { version: "1.2.0", protocol: PROTOCOL, image: OLD_IMAGE }, { runnerImage: OLD_IMAGE });
    expect((await NodeModel.findById(nodeId).lean())?.update?.state).toBe("running");
    await updates.noteRunnerVersion(nodeId, { version: "1.3.0", protocol: PROTOCOL, image: NEW_IMAGE }, { runnerImage: OLD_IMAGE });
    expect((await NodeModel.findById(nodeId).lean())?.update).toBeUndefined();
    const logs = await ProjectLogModel.find({ action: "NODE_UPDATED" }).lean();
    expect(logs).toHaveLength(1);
    expect(logs[0].details).toMatchObject({ nodeId, result: "updated", from: "1.2.0", to: "1.3.0" });
    expect(logs[0].actor.toString()).toBe(admin.toString());
  });

  it("ends it as failed, with the runner's reason, when the helper went back to the old runner", async () => {
    const nodeId = await activeNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    await updates.noteRunnerVersion(
      nodeId,
      { version: "1.2.0", protocol: PROTOCOL, image: OLD_IMAGE, updateFailed: { image: NEW_IMAGE, error: "The new runner stopped (exit code 1)" } },
      { runnerImage: OLD_IMAGE },
    );
    expect((await NodeModel.findById(nodeId).lean())?.update).toMatchObject({ state: "failed", error: "The new runner stopped (exit code 1)" });
    expect((await ProjectLogModel.findOne({ action: "NODE_UPDATED" }).lean())?.details).toMatchObject({ result: "failed" });
  });

  it("ends it as failed when the order fails, and lets it be tried again", async () => {
    const nodeId = await activeNode();
    const { OrderError } = await import("@/lib/nodes/outbox");
    answer = async () => {
      throw new OrderError("refused", "REFUSED", "The image is not of this runner's repository");
    };
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    expect((await NodeModel.findById(nodeId).lean())?.update).toMatchObject({ state: "failed", error: expect.stringMatching(/repository/) });
    answer = async () => ({ state: "updating" });
    await expect(updates.startRunnerUpdate(nodeId, admin.toString())).resolves.toEqual({ state: "updating" });
  });

  it("ends it as failed when the runner does not come back in time", async () => {
    const nodeId = await activeNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    await NodeModel.updateOne({ _id: nodeId }, { $set: { "update.at": new Date(Date.now() - updates.UPDATE_TIMEOUT_MS - 1000) } });
    await updates.settleRunnerUpdates();
    expect((await NodeModel.findById(nodeId).lean())?.update?.state).toBe("failed");
  });

  it("clears the record without a log when the runner runs that image already", async () => {
    const nodeId = await activeNode({ runnerImage: NEW_IMAGE });
    answer = async () => ({ state: "current" });
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    expect((await NodeModel.findById(nodeId).lean())?.update).toBeUndefined();
    expect(await ProjectLogModel.countDocuments({ action: "NODE_UPDATED" })).toBe(0);
  });

  it("refuses a second update while one is under way", async () => {
    const nodeId = await activeNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await expect(updates.startRunnerUpdate(nodeId, admin.toString())).rejects.toMatchObject({ statusCode: 409, code: "UPDATE_RUNNING" });
  });

  it("refuses a runner from before the protocol: it is updated by hand", async () => {
    const nodeId = await activeNode({ runnerProtocol: undefined });
    await expect(updates.startRunnerUpdate(nodeId, admin.toString())).rejects.toMatchObject({ code: "UPDATE_BY_HAND" });
    expect(sent).toEqual([]);
  });

  it("refuses a node that is away, revoked or unknown, and a panel without a pinned runner image", async () => {
    const away = await activeNode({}, { seen: false });
    await expect(updates.startRunnerUpdate(away, admin.toString())).rejects.toMatchObject({ code: "NODE_UNREACHABLE" });
    const revoked = await activeNode({ state: "revoked" });
    await expect(updates.startRunnerUpdate(revoked, admin.toString())).rejects.toMatchObject({ statusCode: 404 });
    await expect(updates.startRunnerUpdate("nope", admin.toString())).rejects.toMatchObject({ statusCode: 404 });
    const nodeId = await activeNode();
    process.env.AETHERA_RUNNER_IMAGE = "ghcr.io/jaameypr/aethera-runner:1.3.0";
    try {
      await expect(updates.startRunnerUpdate(nodeId, admin.toString())).rejects.toMatchObject({ code: "NO_RUNNER_IMAGE" });
    } finally {
      process.env.AETHERA_RUNNER_IMAGE = PANEL_IMAGE;
    }
    expect(sent).toEqual([]);
  });

  it("logs a runner updated by hand on the node, once its new image is seen", async () => {
    const nodeId = await activeNode();
    const owner = (await NodeModel.findById(nodeId).lean())!.createdBy.toString();
    await updates.noteRunnerVersion(nodeId, { version: "1.3.0", protocol: PROTOCOL, image: NEW_IMAGE }, { runnerVersion: "1.2.0", runnerImage: OLD_IMAGE });
    const log = await ProjectLogModel.findOne({ action: "NODE_UPDATED" }).lean();
    expect(log?.details).toMatchObject({ byHand: true, from: "1.2.0", to: "1.3.0" });
    // Done on the node, not by whoever added it (review P8): the node is named, no user.
    expect(log?.actor.toString()).toBe(nodeId);
    expect(log?.actor.toString()).not.toBe(owner);
    // The same image again: nothing more.
    await updates.noteRunnerVersion(nodeId, { version: "1.3.0", protocol: PROTOCOL, image: NEW_IMAGE }, { runnerImage: NEW_IMAGE });
    expect(await ProjectLogModel.countDocuments({ action: "NODE_UPDATED" })).toBe(1);
  });

  it("updates every runner that needs it and can take the order, and says why it left the others", async () => {
    const a = await activeNode();
    const b = await activeNode({ runnerImage: NEW_IMAGE });
    const c = await activeNode({ runnerProtocol: undefined });
    const result = await updates.startAllRunnerUpdates(admin.toString());
    expect(result.started).toEqual([a]);
    expect(result.skipped).toEqual([{ nodeId: c, reason: "UPDATE_BY_HAND" }]);
    await flush();
    expect(sent.map((s) => s.nodeId)).toEqual([a]);
    expect(b).toBeTruthy();
  });
});

describe("updating a CloudNet node's runner", () => {
  const cloudnetNode = (over: Record<string, unknown> = {}) =>
    activeNode({
      role: "cloudnet",
      network: new mongoose.Types.ObjectId(),
      runnerVersion: "1.4.0",
      runnerImage: undefined,
      cloudnetVersion: "4.0.0-RC17",
      ...over,
    });
  const said = (version: string, over: Record<string, unknown> = {}) => ({ version, protocol: PROTOCOL, cloudnetVersion: "4.0.0-RC17", ...over });
  const record = async (nodeId: string) => (await NodeModel.findById(nodeId).lean())?.update;
  const logged = async () => (await ProjectLogModel.find({ action: "NODE_UPDATED" }).lean()).map((l) => ({ by: l.actor.toString(), ...l.details }));

  it("needs no update before its first session: its record has the version of its enrollment, and no protocol yet", async () => {
    const enrolled = await cloudnetNode({ runnerProtocol: undefined });
    const shown = async () => (await nodes.listNodes()).find((n) => n.id === enrolled);
    expect(await shown()).toMatchObject({ runnerSupport: null, updatesItself: false });
    expect(await updates.startAllRunnerUpdates(admin.toString())).toEqual({ started: [], skipped: [] });
    await NodeModel.updateOne({ _id: enrolled }, { $set: { runnerProtocol: PROTOCOL } });
    expect(await shown()).toMatchObject({ runnerSupport: "update", updatesItself: true });
    // A servers runner without one is from before the protocol had a number.
    const servers = await activeNode({ runnerProtocol: undefined });
    expect((await nodes.listNodes()).find((n) => n.id === servers)?.runnerSupport).toBe("too-old");
  });

  it("orders cloudnet.update with the version and the SHA-256s the panel pins, never node.update, and puts it on record", async () => {
    const servers = await activeNode();
    const nodeId = await cloudnetNode();
    expect(await updates.startRunnerUpdate(nodeId, admin.toString())).toEqual({ state: "updating" });
    await updates.startRunnerUpdate(servers, admin.toString());
    await flush();
    expect(sent).toEqual([
      { nodeId, type: "cloudnet.update", args: CN_PIN },
      { nodeId: servers, type: "node.update", args: { image: PANEL_IMAGE } },
    ]);
    const update = await record(nodeId);
    expect(update).toMatchObject({ to: "1.5.0", fromVersion: "1.4.0", state: "running" });
    expect(update).not.toHaveProperty("from");
  });

  it("logs it once the runner is back as that version", async () => {
    const nodeId = await cloudnetNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    await updates.noteRunnerVersion(nodeId, said("1.4.0"), { runnerVersion: "1.4.0" });
    expect((await record(nodeId))?.state).toBe("running");
    await updates.noteRunnerVersion(nodeId, said("1.5.0"), { runnerVersion: "1.4.0" });
    expect(await record(nodeId)).toBeUndefined();
    expect(await logged()).toEqual([
      { by: admin.toString(), nodeId, nodeName: expect.any(String), result: "updated", from: "1.4.0", to: "1.5.0" },
    ]);
  });

  it("ends it as failed with the runner's reason when the helper went back, and not for another version's failure", async () => {
    const nodeId = await cloudnetNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    await updates.noteRunnerVersion(nodeId, said("1.4.0", { updateFailed: { version: "1.4.9", error: "another" } }), { runnerVersion: "1.4.0" });
    expect((await record(nodeId))?.state).toBe("running");
    await updates.noteRunnerVersion(
      nodeId,
      said("1.4.0", { updateFailed: { version: "1.5.0", error: "The new runner had no session with the panel within 120 s" } }),
      { runnerVersion: "1.4.0" },
    );
    expect(await record(nodeId)).toMatchObject({ state: "failed", error: "The new runner had no session with the panel within 120 s" });
    expect(await logged()).toEqual([
      expect.objectContaining({ result: "failed", from: "1.4.0", to: "1.5.0", error: "The new runner had no session with the panel within 120 s" }),
    ]);
  });

  it("ends it as failed when the runner or its helper refuses, or the order does not reach it", async () => {
    const { OrderError } = await import("@/lib/nodes/outbox");
    for (const [code, detail] of [["UPDATE_REFUSED", "The release's manifest does not name the SHA-256s the panel pins"], ["DROPPED", undefined]] as const) {
      const nodeId = await cloudnetNode();
      answer = async () => {
        throw new OrderError("The order failed", code, detail);
      };
      await updates.startRunnerUpdate(nodeId, admin.toString());
      await flush();
      expect(await record(nodeId), code).toMatchObject({ state: "failed", error: expect.stringContaining(detail ?? "The order failed") });
    }
  });

  it("leaves it running when the runner was replaced before its answer reached the panel: its version tells", async () => {
    const { OrderError } = await import("@/lib/nodes/outbox");
    for (const code of ["ALREADY_TAKEN", "ANSWER_GONE", "TIMEOUT"]) {
      const nodeId = await cloudnetNode();
      answer = async () => {
        throw new OrderError("No answer", code);
      };
      await updates.startRunnerUpdate(nodeId, admin.toString());
      await flush();
      expect((await record(nodeId))?.state, code).toBe("running");
      await updates.noteRunnerVersion(nodeId, said("1.5.0"), { runnerVersion: "1.4.0" });
      expect(await record(nodeId), code).toBeUndefined();
    }
    // A servers runner answers before it is replaced: it ends as failed, as before.
    const servers = await activeNode();
    await updates.startRunnerUpdate(servers, admin.toString());
    await flush();
    expect((await record(servers))?.state).toBe("failed");
  });

  it("shows one that went back after the panel had seen the new runner, and logged it as done, as failed", async () => {
    const nodeId = await cloudnetNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    await updates.noteRunnerVersion(nodeId, said("1.5.0"), { runnerVersion: "1.4.0" });
    expect(await record(nodeId)).toBeUndefined();
    await ProjectLogModel.deleteMany({});

    // The helper did not see the new runner's session and put the one before back.
    const error = "The new runner had no session with the panel within 120 s";
    const back = said("1.4.0", { updateFailed: { version: "1.5.0", error } });
    await updates.noteRunnerVersion(nodeId, back, { runnerVersion: "1.5.0" });
    await updates.noteRunnerVersion(nodeId, back, { runnerVersion: "1.4.0" });
    expect((await nodes.listNodes()).find((n) => n.id === nodeId)?.update).toMatchObject({ state: "failed", error });
    expect(await record(nodeId)).toMatchObject({ to: "1.5.0", fromVersion: "1.4.0" });
    // Failed, once; not an update by hand to the older version.
    expect(await logged()).toEqual([{ by: nodeId, nodeId, nodeName: expect.any(String), result: "failed", from: "1.4.0", to: "1.5.0", error }]);
    // It can be ordered again.
    await expect(updates.startRunnerUpdate(nodeId, admin.toString())).resolves.toEqual({ state: "updating" });
    await flush();
  });

  it("is refused when the panel pins no CloudNet runner, the node's is newer or the same, or the node is away", async () => {
    const start = (nodeId: string) => updates.startRunnerUpdate(nodeId, admin.toString());
    const nodeId = await cloudnetNode();
    for (const [name, value, code] of [["AETHERA_CLOUDNET_RUNNER", CLOUDNET_RUNNER, "NO_CLOUDNET_RUNNER"], ["APP_PUBLIC_URL", "https://panel.example.com", "NO_PANEL_URL"]] as const) {
      delete process.env[name];
      try {
        await expect(start(nodeId)).rejects.toMatchObject({ statusCode: 409, code });
      } finally {
        process.env[name] = value;
      }
    }
    await expect(start(await cloudnetNode({ runnerVersion: "1.5.1" }))).rejects.toMatchObject({ statusCode: 409, code: "RUNNER_TOO_NEW" });
    await expect(start(await cloudnetNode({ runnerVersion: "1.5.0" }))).rejects.toMatchObject({ statusCode: 409, code: "RUNNER_CURRENT" });
    const away = await cloudnetNode();
    await flush();
    presence.forget(away);
    await NodeModel.updateOne({ _id: away }, { $set: { lastSeenAt: new Date(0) } });
    await expect(start(away)).rejects.toMatchObject({ code: "NODE_UNREACHABLE" });
    // It needs no servers runner image.
    const other = await cloudnetNode();
    delete process.env.AETHERA_RUNNER_IMAGE;
    try {
      await expect(start(other)).resolves.toEqual({ state: "updating" });
    } finally {
      process.env.AETHERA_RUNNER_IMAGE = PANEL_IMAGE;
    }
    await flush();
    expect(sent.map((s) => s.nodeId)).toEqual([other]);
  });

  it("is in the update of all, beside the servers nodes; a role this panel does not know is in neither", async () => {
    const servers = await activeNode();
    const cloudnet = await cloudnetNode();
    const unknown = await activeNode();
    await NodeModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(unknown) }, { $set: { role: "proxy" } });
    expect((await updates.startAllRunnerUpdates(admin.toString())).started.sort()).toEqual([servers, cloudnet].sort());
    await flush();
    expect(sent.map((s) => s.type).sort()).toEqual(["cloudnet.update", "node.update"]);
    await expect(updates.startRunnerUpdate(unknown, admin.toString())).rejects.toMatchObject({ statusCode: 409, code: "WRONG_ROLE" });

    // Without one of the two, only the nodes it is for are left out, with why; without both, it is refused.
    await NodeModel.updateMany({}, { $unset: { update: 1 } });
    delete process.env.AETHERA_CLOUDNET_RUNNER;
    try {
      const all = await updates.startAllRunnerUpdates(admin.toString());
      expect(all).toEqual({ started: [servers], skipped: [{ nodeId: cloudnet, reason: "NO_CLOUDNET_RUNNER" }] });
      delete process.env.AETHERA_RUNNER_IMAGE;
      await expect(updates.startAllRunnerUpdates(admin.toString())).rejects.toMatchObject({ code: "NO_RUNNER_IMAGE" });
    } finally {
      process.env.AETHERA_RUNNER_IMAGE = PANEL_IMAGE;
      process.env.AETHERA_CLOUDNET_RUNNER = CLOUDNET_RUNNER;
    }
    await flush();
  });

  it("logs it as failed, under who ordered it, when the node is removed before it ended", async () => {
    const nodeId = await cloudnetNode();
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    await nodes.removeNode(nodeId, new mongoose.Types.ObjectId().toString(), { leaveData: true });
    expect(await record(nodeId)).toBeUndefined();
    expect(await logged()).toEqual([
      { by: admin.toString(), nodeId, nodeName: expect.any(String), result: "failed", from: "1.4.0", to: "1.5.0", error: "The node was removed before the update ended" },
    ]);
  });

  it("logs one updated by hand on the node once its new version is seen, and a failed update ends with it", async () => {
    const nodeId = await cloudnetNode();
    answer = async () => {
      throw new Error("refused");
    };
    await updates.startRunnerUpdate(nodeId, admin.toString());
    await flush();
    expect((await record(nodeId))?.state).toBe("failed");
    await ProjectLogModel.deleteMany({});
    // The same version again: nothing.
    await updates.noteRunnerVersion(nodeId, said("1.4.0"), { runnerVersion: "1.4.0" });
    expect(await logged()).toEqual([]);
    await updates.noteRunnerVersion(nodeId, said("1.5.0"), { runnerVersion: "1.4.0" });
    expect(await logged()).toEqual([{ by: nodeId, nodeId, nodeName: expect.any(String), result: "updated", byHand: true, from: "1.4.0", to: "1.5.0" }]);
    expect(await record(nodeId)).toBeUndefined();
  });
});

describe("a runner updated by hand, as the panel comes to know it", () => {
  // Its session writes its version into the record before the panel asks it
  // (the runner's session route), so the record alone does not say it changed.
  it.each([
    ["a CloudNet node's", "cloudnet", undefined, undefined],
    ["a servers node's", "servers", OLD_IMAGE, NEW_IMAGE],
  ])("%s is logged with the version before, once", async (_whose, role, imageWas, imageIs) => {
    updates.watchRunnerUpdates();
    try {
      const nodeId = await activeNode({
        role,
        runnerVersion: "1.4.0",
        runnerImage: imageWas,
        ...(role === "cloudnet" ? { network: new mongoose.Types.ObjectId(), cloudnetVersion: "4.0.0-RC17" } : {}),
      });
      const logged = async () => (await ProjectLogModel.find({ action: "NODE_UPDATED" }).lean()).map((l) => l.details);
      const runs = async (version: string, image?: string) => {
        answer = async (type) => {
          if (type !== "node.version") throw new Error("not asked here");
          return { version, protocol: PROTOCOL, ...(image ? { image } : { cloudnetVersion: "4.0.0-RC17" }) };
        };
        presence.forget(nodeId);
        await NodeModel.updateOne({ _id: nodeId }, { $set: { runnerVersion: version } });
        presence.touch(nodeId);
        presence.connected(nodeId, role as "cloudnet" | "servers");
        await new Promise((resolve) => setTimeout(resolve, 150));
      };
      await runs("1.4.0", imageWas);
      expect(await logged()).toEqual([]);
      await runs("1.5.0", imageIs);
      await runs("1.5.0", imageIs);
      expect(await logged()).toEqual([expect.objectContaining({ nodeId, byHand: true, result: "updated", from: "1.4.0", to: "1.5.0" })]);
    } finally {
      globalThis.aetheraRunnerUpdates?.();
      globalThis.aetheraRunnerUpdates = undefined;
    }
  });
});

describe("a runner is not updated while work runs on its node (review P1)", () => {
  it("refuses while a backup job, a restore, a move or a run of empty this host touches the node, and update-all says why", async () => {
    const { AsyncJobModel } = await import("@/lib/db/models/async-job");
    const { ServerMoveModel } = await import("@/lib/db/models/server-move");
    const { HostEmptyRunModel } = await import("@/lib/db/models/host-empty-run");
    await AsyncJobModel.deleteMany({});
    await ServerMoveModel.collection.deleteMany({});
    await HostEmptyRunModel.collection.deleteMany({});
    const nodeId = await activeNode();
    const elsewhere = await activeNode();
    const { insertedId: serverId } = await ServerModel.collection.insertOne({ name: "s", host: nodeId, status: "stopped" });
    const busy = () => updates.startRunnerUpdate(nodeId, admin.toString());

    // A backup job of one of its servers, pending or running.
    const job = await AsyncJobModel.create({ type: "backup:create", status: "pending", payload: { serverId: serverId.toString() } });
    await expect(busy()).rejects.toMatchObject({ statusCode: 409, code: "NODE_BUSY" });
    await AsyncJobModel.updateOne({ _id: job._id }, { $set: { status: "running" } });
    await expect(busy()).rejects.toMatchObject({ code: "NODE_BUSY" });
    await AsyncJobModel.updateOne({ _id: job._id }, { $set: { status: "done" } });

    // A restore into one of its servers.
    await ServerModel.collection.updateOne({ _id: serverId }, { $set: { restoringSince: new Date() } });
    await expect(busy()).rejects.toMatchObject({ code: "NODE_BUSY" });
    await ServerModel.collection.updateOne({ _id: serverId }, { $set: { restoringSince: null } });

    // A move from or to it, and a run of "empty this host" from it.
    const move = await ServerMoveModel.collection.insertOne({ state: "moving", from: "local", to: nodeId, waitingFor: null, error: null });
    await expect(busy()).rejects.toMatchObject({ code: "NODE_BUSY" });
    await ServerMoveModel.collection.updateOne({ _id: move.insertedId }, { $set: { state: "done" } });
    // One that went back, while the backups made on it are moved back; not one between other hosts.
    await ServerMoveModel.collection.updateOne(
      { _id: move.insertedId },
      { $set: { state: "reverted", targetBackupsMoving: { by: "a-panel", run: "a-run", at: new Date() } } },
    );
    await expect(busy()).rejects.toMatchObject({ code: "NODE_BUSY" });
    await ServerMoveModel.collection.updateOne({ _id: move.insertedId }, { $set: { to: elsewhere } });
    expect(await updates.workOnNode(nodeId)).toBeNull();
    await ServerMoveModel.collection.updateOne({ _id: move.insertedId }, { $unset: { targetBackupsMoving: 1 } });
    const run = await HostEmptyRunModel.collection.insertOne({ state: "running", from: nodeId, to: elsewhere });
    await expect(busy()).rejects.toMatchObject({ code: "NODE_BUSY" });

    // Update all: this node and the run's target are left out, with why.
    const all = await updates.startAllRunnerUpdates(admin.toString());
    expect(all.skipped).toEqual([
      { nodeId, reason: "NODE_BUSY" },
      { nodeId: elsewhere, reason: "NODE_BUSY" },
    ]);
    expect(all.started).toEqual([]);
    expect(sent).toEqual([]);

    // Work on another node holds nothing back here.
    await HostEmptyRunModel.collection.updateOne({ _id: run.insertedId }, { $set: { state: "done" } });
    await AsyncJobModel.create({ type: "backup:create", status: "running", payload: { serverId: new mongoose.Types.ObjectId().toString() } });
    expect(await busy()).toEqual({ state: "updating" });
    await flush();
    expect(sent.map((s) => s.type)).toEqual(["node.update"]);
  });
});

describe("removing a node", () => {
  it("refuses while servers or backups are on it, unless told to leave them there", async () => {
    const nodeId = await activeNode();
    await ServerModel.collection.insertOne({ name: "s", host: nodeId });
    await expect(nodes.removeNode(nodeId, admin.toString(), { leaveData: false })).rejects.toMatchObject({
      statusCode: 409,
      code: "NODE_NOT_EMPTY",
    });
    expect((await NodeModel.findById(nodeId).lean())?.state).toBe("active");
    const removed = await nodes.removeNode(nodeId, admin.toString(), { leaveData: true });
    expect(removed).toMatchObject({ servers: 1, backups: 0 });
    expect((await NodeModel.findById(nodeId).lean())?.state).toBe("removed");
  });

  it("counts a backup kept on it, or a copy there", async () => {
    const nodeId = await activeNode();
    await BackupModel.collection.insertOne({ host: "local", copies: [{ host: nodeId, path: "x" }] });
    // No restore put a copy on it (#69).
    expect(await nodes.leftOnNode(nodeId)).toEqual({ servers: 0, backups: 1, restoreCopies: [] });
  });

  it("lists the restore copies left on it by when its runner was last seen, also days after (beh 1)", async () => {
    const { RestoreCopyModel } = await import("@/lib/db/models/restore-copy");
    const hour = 60 * 60_000;
    const lastSeenAt = new Date(Date.now() - 72 * hour);
    const nodeId = await activeNode({ lastSeenAt }, { seen: false });
    const copy = (location: string, createdAt: Date) =>
      RestoreCopyModel.collection.insertOne({ host: nodeId, location, size: 7, createdAt, updatedAt: createdAt });
    // Put there an hour before its runner was last seen: it did not run since to remove it.
    await copy("restores/left.tar.gz", new Date(lastSeenAt.getTime() - hour));
    // Two days older than that: its runner removed it while it ran.
    await copy("restores/swept.tar.gz", new Date(lastSeenAt.getTime() - 48 * hour));
    const listed = async () => (await nodes.leftOnNode(nodeId)).restoreCopies.map((c) => c.location);
    expect(await listed()).toEqual(["restores/left.tar.gz"]);
    // Revoked days after it went away: still there.
    await NodeModel.updateOne({ _id: nodeId }, { $set: { state: "revoked", revokedAt: new Date() } });
    expect(await listed()).toEqual(["restores/left.tar.gz"]);
  });

  it("lists on a connected node only the restore copies its runner has not removed yet (beh 1)", async () => {
    const { RestoreCopyModel } = await import("@/lib/db/models/restore-copy");
    const hour = 60 * 60_000;
    const nodeId = await activeNode({ lastSeenAt: new Date() });
    for (const [location, age] of [["restores/new.tar.gz", hour], ["restores/old.tar.gz", 48 * hour]] as const) {
      const createdAt = new Date(Date.now() - age);
      await RestoreCopyModel.collection.insertOne({ host: nodeId, location, size: 7, createdAt, updatedAt: createdAt });
    }
    expect((await nodes.leftOnNode(nodeId)).restoreCopies.map((c) => c.location)).toEqual(["restores/new.tar.gz"]);
  });

  it("revokes its key first, logs both, and shows the commands that uninstall the runner", async () => {
    const nodeId = await activeNode();
    const removed = await nodes.removeNode(nodeId, admin.toString(), { leaveData: false });
    expect(removed.uninstall).toBe("curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --uninstall");
    expect(removed.purge).toBe("curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --uninstall --purge");
    const node = await NodeModel.findById(nodeId).lean();
    expect(node).toMatchObject({ state: "removed" });
    expect(node?.revokedAt).toBeInstanceOf(Date);
    expect(node?.removedBy?.toString()).toBe(admin.toString());
    const actions = (await ProjectLogModel.find().sort({ createdAt: 1 }).lean()).map((l) => l.action);
    expect(actions).toEqual(["NODE_REVOKED", "NODE_REMOVED"]);
    expect(presence.isOnline(nodeId)).toBe(false);
    // Gone from the list, and shown as removed where something was left on it.
    expect((await nodes.listNodes()).map((n) => n.id)).not.toContain(nodeId);
    expect(await nodes.isRemovedNode(nodeId)).toBe(true);
    expect((await nodes.nodeViews([nodeId])).get(nodeId)?.removed).toBe(true);
  });

  it("removes a revoked node, and not one removed already", async () => {
    const nodeId = await activeNode({ state: "revoked" });
    await nodes.removeNode(nodeId, admin.toString(), { leaveData: false });
    expect(await ProjectLogModel.countDocuments({ action: "NODE_REVOKED" })).toBe(0);
    await expect(nodes.removeNode(nodeId, admin.toString(), { leaveData: false })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("lets the removed node's name be used again, and never its key", async () => {
    const nodeId = await activeNode({ name: "alpha" });
    const key = (await NodeModel.findById(nodeId).lean())!.publicKey!;
    await nodes.removeNode(nodeId, admin.toString(), { leaveData: false });
    await expect(nodes.addNode("alpha", admin.toString())).resolves.toMatchObject({ nodeName: "alpha" });
    await expect(NodeModel.create({ name: "beta", state: "active", publicKey: key, createdBy: admin })).rejects.toThrow(/duplicate/);
  });
});
