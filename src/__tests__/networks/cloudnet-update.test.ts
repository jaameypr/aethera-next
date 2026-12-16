import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { CLOUDNET_CURRENT, cloudnetRelease, releaseDigest, type CloudnetUpdateResult, type CloudnetUpdateState } from "@/host/protocol/cloudnet-releases";
import { PROTOCOL } from "@/host/protocol/messages";
import { networkLogKey } from "@/lib/constants/nodes";
import { APP_VERSION } from "@/lib/version";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// A network's CloudNet (#65): its version, and the update of it on all its
// nodes, one after another. What a node does with the order is
// host/cloudnet-own-update.test.ts; here the nodes are played.

const NEW = CLOUDNET_CURRENT.version;
const OLD = "4.0.0-RC16";

type Played = (order: { id: string; version: string; digest: string }) => Promise<unknown> | unknown;

const fake = vi.hoisted(() => ({
  online: new Set<string>(),
  sent: [] as { nodeId: string; type: string; args: Record<string, unknown> }[],
  takes: new Map<string, unknown>(),
  states: new Map<string, unknown>(),
}));

vi.mock("@/lib/nodes/outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/outbox")>()),
  sendOrder: vi.fn(async (nodeId: string, type: string, args: Record<string, unknown>) => {
    if (type !== "cloudnet.updateState") fake.sent.push({ nodeId, type, args });
    if (type === "cloudnet.updateCloudnet") {
      const takes = fake.takes.get(nodeId) as Played | undefined;
      return takes ? takes(args as never) : { state: "updating" };
    }
    if (type === "cloudnet.updateState") {
      const state = fake.states.get(nodeId);
      if (state === undefined) throw new Error("away");
      return state;
    }
    return { state: "updating" };
  }),
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (nodeId: string) => fake.online.has(nodeId),
}));

setUpNetworkDb();

let service: typeof import("@/lib/networks/cloudnet-update");
let versions: typeof import("@/lib/networks/cloudnet-version");
let outbox: typeof import("@/lib/nodes/outbox");
let updateRoute: typeof import("@/app/api/networks/[key]/cloudnet-update/route");
let runnerRoute: typeof import("@/app/api/networks/[key]/nodes/[nodeId]/update/route");
let nodesRoute: typeof import("@/app/api/networks/[key]/nodes/route");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let f: NetworkFixture;

const PACE = { pollMs: 5, unknownMaxMs: 60, maxMs: 5000 };
const PIN = `1.2.3 ${"a".repeat(64)} ${"b".repeat(64)}`;

beforeAll(async () => {
  process.env.AETHERA_CLOUDNET_RUNNER = PIN;
  service = await import("@/lib/networks/cloudnet-update");
  versions = await import("@/lib/networks/cloudnet-version");
  outbox = await import("@/lib/nodes/outbox");
  updateRoute = await import("@/app/api/networks/[key]/cloudnet-update/route");
  runnerRoute = await import("@/app/api/networks/[key]/nodes/[nodeId]/update/route");
  nodesRoute = await import("@/app/api/networks/[key]/nodes/route");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  // Several nodes in a network come with clusters; the update is made for them.
  await NodeModel.collection.dropIndex("network_1").catch(() => {});
});

beforeEach(async () => {
  fake.online.clear();
  fake.sent.length = 0;
  fake.takes.clear();
  fake.states.clear();
  f = await networkFixture();
  await NetworkModel.updateOne({ _id: f.id }, { $set: { cloudnetVersion: OLD } });
  await UserModel.updateMany({ _id: { $in: [f.users.manager, f.users.outsider] } }, { $push: { permissions: { name: "nodes.manage", allow: true } } });
  // Starting one is told apart from carrying it out: the tests do that themselves.
  globalThis.aetheraCloudnetUpdates = new Set([f.id]);
});

afterEach(() => {
  globalThis.aetheraCloudnetUpdates = undefined;
  vi.restoreAllMocks();
});

/** An active node of the network, connected, with the old CloudNet and the panel's runner. */
async function node(name: string, over: Record<string, unknown> = {}): Promise<string> {
  const id = await activeCloudnetNode(f.id, name);
  await NodeModel.updateOne({ _id: id }, { $set: { cloudnetVersion: OLD, runnerVersion: APP_VERSION, ...over } });
  fake.online.add(id);
  return id;
}

const ended = (id: string, over: Partial<CloudnetUpdateResult> = {}): CloudnetUpdateState =>
  ({ running: null, last: { id, ok: true, from: OLD, to: NEW, at: new Date().toISOString(), missing: [], ...over } }) as unknown as CloudnetUpdateState;

/** The node takes the order and says afterwards what `last` says of it. */
function plays(nodeId: string, over: Partial<CloudnetUpdateResult> = {}, before: () => Promise<unknown> | void = () => {}): void {
  fake.takes.set(nodeId, (async (order) => {
    await before();
    fake.states.set(nodeId, ended(order.id, over));
    return { state: "updating" };
  }) satisfies Played);
}

const post = (user: string, body: unknown) =>
  callRoute(updateRoute.POST, { method: "POST", user, params: { key: f.key }, body });
const start = () => post(f.users.manager, { version: NEW });
const updateOf = async () => (await NetworkModel.findById(f.id).lean())!.cloudnetUpdate;
const orders = () => fake.sent.filter((s) => s.type === "cloudnet.updateCloudnet");
const entries = async () =>
  (await ProjectLogModel.find({ projectKey: networkLogKey(f.id), action: "NETWORK_CLOUDNET_UPDATED" }).sort({ createdAt: 1 }).lean()).map(
    (e) => e.details as Record<string, unknown>,
  );

describe("starting an update of CloudNet", () => {
  it("needs nodes.manage and the network: neither one alone", async () => {
    await node("n1");
    for (const user of [f.users.owner, f.users.admin, f.users.viewer]) expect((await post(user, { version: NEW })).status).toBe(403);
    for (const user of [f.users.outsider, f.users.superadmin]) expect((await post(user, { version: NEW })).status).toBe(404);
    expect(await updateOf()).toBeUndefined();
    const ok = await start();
    expect(ok.status).toBe(202);
    expect(await updateOf()).toMatchObject({ state: "running", from: OLD, to: NEW, nodes: [{ name: "n1", state: "waiting" }] });
    expect(await entries()).toEqual([expect.objectContaining({ result: "started", from: OLD, to: NEW, nodes: "n1" })]);
  });

  it("takes only a version of the panel's list", async () => {
    await node("n1");
    for (const version of [OLD, "4.0.0-RC99", "../../x", "", null, { $ne: 1 }, ["4"]]) {
      const res = await post(f.users.manager, { version });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "CLOUDNET_VERSION_UNSUPPORTED" });
    }
    expect((await post(f.users.manager, "[]")).status).toBe(400);
    expect(await updateOf()).toBeUndefined();
  });

  it("touches no node while one of them is not ready, and says which", async () => {
    const first = await node("a1");
    const other = await node("b1");
    const refused = async (code: string, name: string | null) => {
      const res = await start();
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe(code);
      if (name) expect(body.error).toContain(name);
      expect((await service.networkCloudnetView(f.id, true)).block).toEqual({ code, node: name });
    };
    fake.online.delete(other);
    await refused("NODE_UNREACHABLE", "b1");
    fake.online.add(other);
    await NodeModel.updateOne({ _id: other }, { $set: { runnerVersion: "1.1.0" } });
    await refused("RUNNER_OUTDATED", "b1");
    await NodeModel.updateOne({ _id: other }, { $set: { runnerVersion: APP_VERSION, update: { state: "running", at: new Date(), image: "x" } } });
    await refused("RUNNER_UPDATE_RUNNING", "b1");
    await NodeModel.updateOne({ _id: other }, { $unset: { update: 1 }, $set: { cloudnetVersion: "4.1.0" } });
    await refused("CLOUDNET_NEWER", "b1");
    await NodeModel.updateMany({ _id: { $in: [first, other] } }, { $set: { cloudnetVersion: NEW } });
    await refused("CLOUDNET_CURRENT", null);
    await NodeModel.updateMany({ _id: { $in: [first, other] } }, { $set: { state: "revoked" } });
    await refused("NO_ACTIVE_NODE", null);
    expect(orders()).toEqual([]);
    expect(await updateOf()).toBeUndefined();
  });

  it("runs once at a time, also for two who press at once", async () => {
    await node("n1");
    const answers = await Promise.all([start(), start(), start()]);
    expect(answers.map((r) => r.status).sort()).toEqual([202, 409, 409]);
    expect(await (await start()).json()).toMatchObject({ code: "CLOUDNET_UPDATE_RUNNING" });
    expect(await entries()).toHaveLength(1);
  });

  it("not while the network's cluster is changed, and no change of it starts while the update runs", async () => {
    const nodeId = await node("n1");
    const { JOB_STALE_MS, jobDone, startJob } = await import("@/lib/networks/cluster-job");
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const change = (work: () => Promise<void>) => startJob(f.id, f.users.manager, { kind: "apply", nodeId: null, nodeName: "" }, work);
    await change(() => held);
    const busy = await start();
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "CLUSTER_BUSY" });
    expect(await updateOf()).toBeUndefined();
    expect(await entries()).toEqual([]);
    release();
    await jobDone(f.id);
    // One whose panel is gone holds nothing up.
    await NetworkModel.updateOne({ _id: f.id }, { $set: { "cluster.job.state": "running", "cluster.job.beat": new Date(Date.now() - JOB_STALE_MS - 1000) } });
    expect((await start()).status).toBe(202);

    const work = vi.fn(async () => {});
    await expect(change(work)).rejects.toMatchObject({ code: "CLOUDNET_UPDATE_RUNNING" });
    plays(nodeId);
    await service.carryOutCloudnetUpdate(f.id, PACE);
    await change(work);
    await jobDone(f.id);
    expect(work).toHaveBeenCalledOnce();
  });
});

describe("the update of a network's nodes", () => {
  it("goes one after another, with the list's version and digest, and pins the network at its end", async () => {
    const [a, b] = [await node("a1"), await node("b1")];
    const done = await node("c1", { cloudnetVersion: NEW });
    plays(a, { missing: ["Survival-1"] }, async () => expect((await updateOf())?.nodes.map((n) => n.state)).toEqual(["running", "waiting"]));
    plays(b, {}, async () => expect((await updateOf())?.nodes.map((n) => n.state)).toEqual(["done", "running"]));
    expect((await start()).status).toBe(202);
    await service.carryOutCloudnetUpdate(f.id, PACE);

    expect(orders().map((o) => o.nodeId)).toEqual([a, b]);
    expect(orders().map((o) => o.nodeId)).not.toContain(done);
    for (const { args } of orders()) {
      expect(args).toEqual({ id: expect.stringMatching(/^[0-9a-f]{24}$/), version: NEW, digest: releaseDigest(cloudnetRelease(NEW)!) });
    }
    const network = await NetworkModel.findById(f.id).lean();
    expect(network?.cloudnetVersion).toBe(NEW);
    expect(network?.cloudnetUpdate).toMatchObject({ state: "done", nodes: [{ state: "done", missing: ["Survival-1"] }, { state: "done" }] });
    expect(await NodeModel.countDocuments({ network: f.id, cloudnetVersion: NEW })).toBe(3);
    expect(await entries()).toEqual([
      expect.objectContaining({ result: "started" }),
      expect.objectContaining({ result: "updated", from: OLD, to: NEW, nodes: "a1, b1", missing: "Survival-1" }),
    ]);
  });

  it("stops at the first node that failed: the rest keeps its CloudNet, and nothing is called updated", async () => {
    const [a, b] = [await node("a1"), await node("b1")];
    plays(a, { ok: false, back: true, reason: "REST did not answer \u001b[31mred\u0007 within 300 s" });
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);

    expect(orders().map((o) => o.nodeId)).toEqual([a]);
    const network = await NetworkModel.findById(f.id).lean();
    expect(network?.cloudnetVersion).toBe(OLD);
    expect(network?.cloudnetUpdate).toMatchObject({ state: "failed", nodes: [{ state: "failed", back: true }, { state: "skipped" }] });
    expect(await NodeModel.countDocuments({ _id: { $in: [a, b] }, cloudnetVersion: OLD })).toBe(2);
    const logged = await entries();
    expect(logged.map((e) => e.result)).toEqual(["started", "failed"]);
    expect(logged[1]).toMatchObject({ nodeName: "a1", error: expect.stringContaining("REST did not answer") });
    // What a node says is plain text, in the log as on the page.
    for (const said of [String(logged[1].error), network!.cloudnetUpdate!.nodes[0].error!]) expect(said).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    // Again: the one that failed and the one that was left out.
    plays(a);
    plays(b);
    expect((await start()).status).toBe(202);
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect((await updateOf())?.state).toBe("done");
  });

  it("fails where the node does not take the order, and says why", async () => {
    const a = await node("a1");
    fake.takes.set(a, () => {
      throw new outbox.OrderError("The node refused", "UPDATE_REFUSED", "The disk is full");
    });
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect(await updateOf()).toMatchObject({ state: "failed", nodes: [{ state: "failed", back: true, error: expect.stringContaining("The disk is full") }] });
  });

  it.each([
    ["nodes.manage", async (id: string) => void (await UserModel.updateOne({ _id: id }, { $pull: { permissions: { name: "nodes.manage" } } }))],
    ["the network", async (id: string) => void (await NetworkModel.updateOne({ _id: f.id }, { $pull: { members: { userId: new mongoose.Types.ObjectId(id) } } }))],
    ["the account", async (id: string) => void (await UserModel.updateOne({ _id: id }, { $set: { enabled: false } }))],
  ])("touches no further node once who started it has lost %s", async (_what, lose) => {
    const [a, b] = [await node("a1"), await node("b1")];
    plays(a, {}, () => lose(f.users.manager));
    plays(b);
    expect((await start()).status).toBe(202);
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect(orders().map((o) => o.nodeId)).toEqual([a]);
    expect(await updateOf()).toMatchObject({
      state: "failed",
      nodes: [{ state: "done" }, { state: "failed", back: true, error: expect.stringMatching(/Who started this update may no longer/) }],
    });
    expect((await entries()).at(-1)).toMatchObject({ result: "failed", nodeName: "b1" });
  });

  it("says of a node that its services could not be read before", async () => {
    const [a, b] = [await node("a1"), await node("b1")];
    plays(a, { unread: true });
    plays(b, { unread: true, ok: false, reason: "no", back: true });
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    const { update } = await service.networkCloudnetView(f.id, true);
    expect(update!.nodes.map((n) => [n.state, n.unread])).toEqual([["done", true], ["failed", true]]);
  });

  const backupRuns = () => {
    throw new outbox.OrderError("The node refused", "BACKUP_BUSY", "A backup is being made or restored on this node");
  };
  const WAITS = { ...PACE, busyPollMs: 5, busyMaxMs: 5000 };

  it("waits where a backup is made or restored, says so meanwhile, and asks again: the node after it has its turn then", async () => {
    const [a, b] = [await node("a1"), await node("b1")];
    let asked = 0;
    fake.takes.set(a, (async (order) => {
      if (++asked === 2) {
        const { nodes, state } = (await updateOf())!;
        expect([state, nodes[0].step, nodes[1].state]).toEqual(["running", "backup", "waiting"]);
      }
      if (asked < 3) backupRuns();
      fake.states.set(a, ended(order.id));
      return { state: "updating" };
    }) satisfies Played);
    plays(b);
    await start();
    await service.carryOutCloudnetUpdate(f.id, WAITS);

    expect(orders().map((o) => o.nodeId)).toEqual([a, a, a, b]);
    expect(new Set(orders().map((o) => o.args.id)).size).toBe(4);
    expect(await updateOf()).toMatchObject({ state: "done", nodes: [{ state: "done" }, { state: "done" }] });
    expect((await entries()).map((e) => e.result)).toEqual(["started", "updated"]);
  });

  it("leaves a node out whose backup takes too long, names it, and updates the others all the same", async () => {
    const [a, b] = [await node("a1"), await node("b1")];
    fake.takes.set(a, backupRuns);
    plays(b);
    await start();
    await service.carryOutCloudnetUpdate(f.id, { ...WAITS, busyMaxMs: 30 });

    const network = await NetworkModel.findById(f.id).lean();
    expect(network?.cloudnetUpdate).toMatchObject({ state: "failed", nodes: [{ state: "skipped", step: "backup" }, { state: "done" }] });
    // Not every node has it, so it is not the network's yet.
    expect(network?.cloudnetVersion).toBe(OLD);
    expect((await entries()).at(-1)).toMatchObject({ result: "failed", nodeName: "a1", error: expect.stringMatching(/backup/) });
    expect((await NodeModel.findById(a).lean())?.cloudnetVersion).toBe(OLD);

    // Again, once the backup is done: the node that was left out.
    fake.sent.length = 0;
    plays(a);
    expect((await start()).status).toBe(202);
    await service.carryOutCloudnetUpdate(f.id, WAITS);
    expect(orders().map((o) => o.nodeId)).toEqual([a]);
    expect((await NetworkModel.findById(f.id).lean())?.cloudnetVersion).toBe(NEW);
  });

  it("goes on waiting after a restart of the panel, and no longer in all; a node that is revoked meanwhile ends it", async () => {
    const a = await node("a1");
    const waited = (ms: number) =>
      NetworkModel.updateOne(
        { _id: f.id },
        { $set: { "cloudnetUpdate.nodes.0.step": "backup", "cloudnetUpdate.nodes.0.busySince": new Date(Date.now() - ms) } },
      );
    fake.takes.set(a, backupRuns);
    await start();
    await waited(6000);
    await service.carryOutCloudnetUpdate(f.id, WAITS);
    expect(orders()).toHaveLength(1);
    expect(await updateOf()).toMatchObject({ nodes: [{ state: "skipped" }] });

    fake.takes.set(a, async () => {
      await NodeModel.updateOne({ _id: a }, { $set: { state: "revoked" } });
      return backupRuns();
    });
    await start();
    await service.carryOutCloudnetUpdate(f.id, WAITS);
    expect(await updateOf()).toMatchObject({ state: "failed", nodes: [{ state: "failed", error: expect.stringContaining("revoked") }] });
  });

  it("asks a node whose answer was lost, and goes by what it says then", async () => {
    const a = await node("a1");
    fake.takes.set(a, ((order) => {
      fake.states.set(a, { running: { id: order.id, step: "stop", to: NEW }, last: null });
      setTimeout(() => fake.states.delete(a), 20); // Its runner restarts…
      setTimeout(() => fake.states.set(a, ended(order.id)), 120); // …for longer than a node may know nothing.
      throw new outbox.OrderError("The node did not answer in time", "TIMEOUT");
    }) satisfies Played);
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect(await updateOf()).toMatchObject({ state: "done", nodes: [{ state: "done", step: "stop" }] });
  });

  it("is not fooled by the end of another update", async () => {
    const a = await node("a1");
    fake.states.set(a, ended("0".repeat(24)));
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect(await updateOf()).toMatchObject({ state: "failed", nodes: [{ error: expect.stringContaining("knows nothing of this update") }] });
    expect((await NetworkModel.findById(f.id).lean())?.cloudnetVersion).toBe(OLD);
  });

  it("ends when the node is revoked, or never says how it ended", async () => {
    const a = await node("a1");
    fake.takes.set(a, async () => {
      await NodeModel.updateOne({ _id: a }, { $set: { state: "revoked" } });
      return {};
    });
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect(await updateOf()).toMatchObject({ state: "failed", nodes: [{ error: expect.stringContaining("revoked") }] });

    const b = await node("b1");
    await start();
    await service.carryOutCloudnetUpdate(f.id, { ...PACE, maxMs: 40 });
    expect(orders().at(-1)?.nodeId).toBe(b);
    expect(await updateOf()).toMatchObject({ state: "failed", nodes: [{ error: expect.stringContaining("did not say in time") }] });
  });

  it("goes on after a restart of the panel, without a second order", async () => {
    const a = await node("a1");
    await start();
    await NetworkModel.updateOne(
      { _id: f.id },
      { $set: { "cloudnetUpdate.nodes.0.state": "running", "cloudnetUpdate.nodes.0.orderId": "abcdef0123456789", "cloudnetUpdate.nodes.0.orderedAt": new Date() } },
    );
    fake.states.set(a, ended("abcdef0123456789"));
    globalThis.aetheraCloudnetUpdates = undefined;
    await service.watchCloudnetUpdates();
    await vi.waitFor(async () => expect((await updateOf())?.state).toBe("done"));
    expect(orders()).toEqual([]);
    globalThis.aetheraCloudnetVersions?.();
    globalThis.aetheraCloudnetVersions = undefined;
  });
});

describe("what the Nodes tab is told", () => {
  it("shows everyone the version and how the update goes, and why it failed only to who may manage nodes", async () => {
    const a = await node("a1");
    plays(a, { ok: false, back: false, reason: "/opt/cloudnet is full" });
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    const get = async (user: string) => (await callRoute(nodesRoute.GET, { method: "GET", user, params: { key: f.key } })).json();
    const viewer = await get(f.users.viewer);
    expect(viewer.cloudnet).toMatchObject({ version: OLD, state: "needed", block: null, update: { state: "failed", nodes: [{ name: "a1", error: null, back: false }] } });
    expect(viewer.runners).toBeNull();
    expect(viewer.runnerUpdateCommand).toBeNull();
    expect(JSON.stringify(viewer)).not.toContain("/opt/cloudnet");
    expect(JSON.stringify(viewer)).not.toContain("orderId");
    const manager = await get(f.users.manager);
    expect(manager.cloudnet.update.nodes[0].error).toContain("/opt/cloudnet is full");
    expect(manager.runners[a]).toMatchObject({ support: "current", update: null });
  });

  it("forgets the end of an update after some days", async () => {
    const a = await node("a1");
    plays(a);
    await start();
    await service.carryOutCloudnetUpdate(f.id, PACE);
    expect((await service.networkCloudnetView(f.id, false)).update?.state).toBe("done");
    await NetworkModel.updateOne({ _id: f.id }, { $set: { "cloudnetUpdate.endedAt": new Date(Date.now() - 4 * 86_400_000) } });
    expect((await service.networkCloudnetView(f.id, false)).update).toBeNull();
  });
});

describe("a network's CloudNet version", () => {
  it("is told apart: current, supported, outdated, too new, not known", () => {
    const releases = [{ version: "4.0.0-RC17" }, { version: "4.0.0" }] as never;
    const state = (v: string | null) => versions.cloudnetVersionState(v, releases);
    expect([state("4.0.0"), state("4.0.0-RC17"), state("4.0.0-RC16"), state("4.1.0"), state("something"), state(null)]).toEqual([
      "current", "available", "needed", "too-new", "too-new", "unknown",
    ]);
    expect(versions.supportedCloudnetVersions()[0]).toBe(NEW);
  });

  it("is the installer's when its only node enrolls, and stays when there are others", async () => {
    const a = await node("a1");
    await versions.pinAtEnrollment(f.id, a);
    expect((await NetworkModel.findById(f.id).lean())?.cloudnetVersion).toBe(NEW);
    await NetworkModel.updateOne({ _id: f.id }, { $set: { cloudnetVersion: OLD } });
    const b = await node("b1");
    await versions.pinAtEnrollment(f.id, b);
    expect((await NetworkModel.findById(f.id).lean())?.cloudnetVersion).toBe(OLD);
  });

  it("follows its nodes once they agree, logged as done on the node; the first word is no change", async () => {
    const versionNow = async () => (await NetworkModel.findById(f.id).lean())?.cloudnetVersion;
    const [a, b] = [await node("a1"), await node("b1")];
    const says = async (id: string, cloudnetVersion?: string) => {
      if (cloudnetVersion) await NodeModel.updateOne({ _id: id }, { $set: { cloudnetVersion } });
      await versions.noteCloudnetVersion(id, { cloudnetVersion });
    };
    await says(a);
    await says(a, NEW);
    expect(await versionNow()).toBe(OLD);
    await says(b, NEW);
    expect(await versionNow()).toBe(NEW);
    expect(await entries()).toEqual([expect.objectContaining({ byHand: true, from: OLD, to: NEW, nodeName: "b1" })]);

    await NetworkModel.updateOne({ _id: f.id }, { $unset: { cloudnetVersion: 1 } });
    await says(b, NEW);
    expect(await versionNow()).toBe(NEW);
    expect(await entries()).toHaveLength(1);
  });

  it("is not changed by what nodes say while the panel updates them, nor by a node that is revoked", async () => {
    const a = await node("a1");
    await start();
    await NodeModel.updateOne({ _id: a }, { $set: { cloudnetVersion: NEW } });
    await versions.noteCloudnetVersion(a, { cloudnetVersion: NEW });
    expect((await NetworkModel.findById(f.id).lean())?.cloudnetVersion).toBe(OLD);
    await NetworkModel.updateOne({ _id: f.id }, { $unset: { cloudnetUpdate: 1 } });
    await NodeModel.updateOne({ _id: a }, { $set: { state: "revoked" } });
    await versions.noteCloudnetVersion(a, { cloudnetVersion: NEW });
    expect((await NetworkModel.findById(f.id).lean())?.cloudnetVersion).toBe(OLD);
  });

  it("lets no new node in beside nodes of another version than the installer brings", async () => {
    await expect(versions.assertInstallerFits(f.id)).resolves.toBeUndefined();
    const a = await node("a1");
    await expect(versions.assertInstallerFits(f.id)).rejects.toMatchObject({ statusCode: 409, code: "NETWORK_CLOUDNET_OTHER" });
    await expect(versions.assertInstallerFits(f.id, a)).resolves.toBeUndefined();
    await NodeModel.updateOne({ _id: a }, { $set: { cloudnetVersion: NEW } });
    await expect(versions.assertInstallerFits(f.id)).resolves.toBeUndefined();
  });
});

describe("updating a node's runner from its network", () => {
  const update = (user: string, nodeId: string) =>
    callRoute(runnerRoute.POST, { method: "POST", user, params: { key: f.key, nodeId } });

  it("takes only a node of this network, from who manages nodes and has the network", async () => {
    const a = await node("a1", { runnerVersion: "1.1.0" });
    const foreign = await activeCloudnetNode(new mongoose.Types.ObjectId().toString(), "foreign");
    const servers = (await NodeModel.create({ name: "servers", state: "active", publicKey: "k", createdBy: new mongoose.Types.ObjectId(), runnerVersion: "1.1.0", runnerProtocol: PROTOCOL }))._id.toString();
    fake.online.add(foreign).add(servers);
    for (const id of [foreign, servers, "x", "0".repeat(24)]) expect((await update(f.users.manager, id)).status).toBe(404);
    expect((await update(f.users.owner, a)).status).toBe(403);
    expect((await update(f.users.outsider, a)).status).toBe(404);
    expect(fake.sent).toEqual([]);
    const get = await (await callRoute(nodesRoute.GET, { method: "GET", user: f.users.manager, params: { key: f.key } })).json();
    expect(get.runners[a]).toMatchObject({ version: "1.1.0", support: "update" });
  });

  it("waits while CloudNet is updated there: that is done by the runner's program", async () => {
    const a = await node("a1");
    await start();
    const res = await update(f.users.manager, a);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CLOUDNET_UPDATE_RUNNING" });
    expect(fake.sent).toEqual([]);
  });
});
