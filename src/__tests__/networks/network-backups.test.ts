import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { HostError } from "@/host/errors";
import { HttpError } from "@/lib/api/errors";
import type { BackupRow, BackupsAnswer } from "@/lib/networks/network-backup-types";
import { FakeDisk, MADE } from "./fake-disk";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { lobby, survival } from "./service-fixture";

// The backups of a network's static services: what the panel keeps of them,
// and that it stays in line with what the node has, whatever was cut short.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeDisk, away: new Set<string>(), seen: null as unknown }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetDiskOrder: (...a: Parameters<FakeDisk["order"]>) => fake.now.order(...a),
  assertCloudnetReachable: async (id: string) => {
    if (fake.away.has(id)) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");
  },
}));
vi.mock("@/lib/nodes/transfer", () => ({
  receiveForOrder: (...a: Parameters<FakeDisk["receive"]>) => fake.now.receive(...a),
  assertTransferRoom: () => {},
}));
vi.mock("@/lib/nodes/presence", () => ({ isOnline: (id: string) => !fake.away.has(id) }));
vi.mock("@/lib/networks/network-state", () => ({ serviceOf: async () => fake.seen }));

setUpNetworkDb();
const { rememberStaticServices } = await import("@/lib/networks/service-records");
const { NetworkBackupModel } = await import("@/lib/db/models/network-backup");
const { NetworkModel } = await import("@/lib/db/models/network");
const { NodeModel } = await import("@/lib/db/models/node");
const { ProjectLogModel } = await import("@/lib/db/models/project-log");
const { ADOPTED_PER_NODE_MAX, forgetNetworkBackups, setBackupRule } = await import("@/lib/networks/network-backups.service");
const { settleBackupsOfNode, countBackupsOfNode } = await import("@/lib/networks/backups-of-node");
const { resolveNetworkAccess } = await import("@/lib/networks/network-access");

const S = "Survival-1";
const DAY = 24 * 3600_000;
let net: NetworkFixture;
let node: string;
let routes: Record<"all" | "make" | "one" | "restore" | "download", Record<string, unknown>>;

beforeAll(async () => {
  routes = {
    all: await import("@/app/api/networks/[key]/backups/route"),
    make: await import("@/app/api/networks/[key]/services/[name]/backups/route"),
    one: await import("@/app/api/networks/[key]/backups/[backupId]/route"),
    restore: await import("@/app/api/networks/[key]/backups/[backupId]/restore/route"),
    download: await import("@/app/api/networks/[key]/backups/[backupId]/download/route"),
  };
  await NetworkBackupModel.syncIndexes();
});

beforeEach(async () => {
  fake.now = new FakeDisk();
  fake.away.clear();
  fake.seen = null;
  forgetNetworkBackups();
  await NetworkBackupModel.deleteMany({});
  net = await networkFixture();
  node = await activeCloudnetNode(net.id, "cn-1");
  await rememberStaticServices(net.id, [survival(node)]);
});

type Over = { user?: string | null; params?: Record<string, string>; query?: Record<string, string>; body?: unknown };
function call(route: keyof typeof routes, method: string, o: Over = {}): Promise<Response> {
  return callRoute(routes[route][method], {
    method,
    user: o.user === undefined ? net.users.manager : o.user,
    params: { key: net.key, name: S, ...o.params },
    url: `/api/networks/x/backups?${new URLSearchParams(o.query)}`,
    body: o.body,
  });
}
const code = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code];
async function list(query?: Record<string, string>): Promise<BackupsAnswer> {
  // Each look of a test asks the node anew.
  globalThis.aetheraNetworkBackups?.nodes.clear();
  const res = await call("all", "GET", { query });
  expect(res.status).toBe(200);
  return res.json();
}
const log = async () =>
  (await ProjectLogModel.find({ projectKey: `_network:${net.id}`, action: /^NETWORK_BACKUP/ }).sort({ _id: 1 }).lean()).map(
    (e) => [e.action.replace("NETWORK_BACKUP_", ""), e.details as Record<string, unknown>, String(e.actor)] as const,
  );
const rowOf = async (id: string) => (await list()).backups.find((b) => b.id === id);
const nextId = () => new mongoose.Types.ObjectId().toString();

/** A backup the panel has and, unless told otherwise, the node too. */
async function kept(over: Record<string, unknown> = {}, onNode = true): Promise<string> {
  const id = nextId();
  await NetworkBackupModel.create({
    _id: id, network: net.id, service: S, node, createdBy: net.users.manager, state: "ready", size: MADE.size, saved: "saved", ...over,
  });
  if (onNode) fake.now.keep(id, (over.service as string | undefined) ?? S);
  return id;
}
async function make(o: Over = {}): Promise<string> {
  const res = await call("make", "POST", o);
  expect(res.status).toBe(202);
  return ((await res.json()) as { id: string }).id;
}
async function ready(id: string): Promise<BackupRow> {
  return vi.waitFor(async () => {
    const row = await rowOf(id);
    expect(row?.state).toBe("ready");
    return row!;
  });
}

describe("who may", () => {
  const id = nextId();
  it.each<[keyof typeof routes, string, Over, "viewer" | "manager"]>([
    ["all", "GET", {}, "viewer"],
    ["make", "POST", {}, "viewer"],
    ["one", "DELETE", { params: { backupId: id } }, "viewer"],
    ["restore", "POST", { params: { backupId: id } }, "viewer"],
    ["download", "GET", { params: { backupId: id } }, "viewer"],
    // What is kept is a setting of the network.
    ["all", "PUT", { body: { keep: 1, days: null } }, "manager"],
  ])("%s %s: not a %s", async (route, method, over, below) => {
    expect((await call(route, method, { ...over, user: net.users[below] })).status).toBe(403);
    expect((await call(route, method, { ...over, user: net.users.outsider })).status).toBe(404);
    expect((await call(route, method, { ...over, user: net.users.superadmin })).status).toBe(404);
    expect((await call(route, method, { ...over, user: null })).status).toBe(401);
    expect(fake.now.asked).toEqual([]);
  });

  it("a backup of another network is none of this one", async () => {
    const other = await networkFixture();
    const theirs = await activeCloudnetNode(other.id, "cn-2");
    const foreign = await kept({ network: other.id, node: theirs });
    for (const backupId of [foreign, foreign.toUpperCase(), "x", nextId()]) {
      expect(await code(await call("one", "DELETE", { params: { backupId } }))).toEqual([404, "BACKUP_NOT_FOUND"]);
      expect(await code(await call("restore", "POST", { params: { backupId } }))).toEqual([404, "BACKUP_NOT_FOUND"]);
      expect(await code(await call("download", "GET", { params: { backupId } }))).toEqual([404, "BACKUP_NOT_FOUND"]);
    }
    expect((await list()).backups).toEqual([]);
    expect(await NetworkBackupModel.countDocuments({})).toBe(1);
  });
});

describe("making a backup", () => {
  it("answers at once, and the list says when it is there, with what the node said of it", async () => {
    let free!: () => void;
    fake.now.hold = { on: "backups.create", until: new Promise((resolve) => (free = resolve)) };
    const id = await make();
    expect(await rowOf(id)).toMatchObject({ state: "creating", service: S, size: 0, saved: null });
    free();
    expect(await ready(id)).toMatchObject({
      service: S, state: "ready", error: null, size: 7, bytes: 30, skipped: 1, saved: "saved",
      createdBy: expect.stringMatching(/^manager/), node: { name: "cn-1", reachable: true, removed: false }, restore: null,
    });
    expect(await log()).toEqual([["CREATED", expect.objectContaining({ backup: id, service: S, nodeName: "cn-1", networkName: "Lobby net" }), net.users.manager]]);
  });

  it("is one at a time per service, also for two who ask at once", async () => {
    let free!: () => void;
    fake.now.hold = { on: "backups.create", until: new Promise((resolve) => (free = resolve)) };
    const both = await Promise.all([call("make", "POST"), call("make", "POST")]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(await code(both.find((r) => r.status === 409)!)).toEqual([409, "BACKUP_BUSY"]);
    expect(await log()).toHaveLength(1);
    free();
  });

  it("is refused while the node works on this service, or on as many as it takes, with nothing written down", async () => {
    fake.now.running = [{ backup: nextId(), service: S, work: "restore" }];
    expect(await code(await call("make", "POST"))).toEqual([409, "BACKUP_BUSY"]);
    fake.now.running = ["A-1", "B-1"].map((service) => ({ backup: nextId(), service, work: "create" as const }));
    expect(await code(await call("make", "POST"))).toEqual([409, "BACKUP_BUSY"]);
    expect(await log()).toEqual([]);
    expect(await NetworkBackupModel.countDocuments({})).toBe(0);
  });

  it("is refused at once while CloudNet is updated on the node, and not while the update waits for a backup there", async () => {
    const updating = (state: string, step?: string) =>
      NetworkModel.updateOne(
        { _id: net.id },
        { $set: { cloudnetUpdate: { to: "4.0.0-RC17", from: null, by: new mongoose.Types.ObjectId(), at: new Date(), state: "running", nodes: [{ nodeId: node, name: "cn-1", state, ...(step ? { step } : {}) }] } } },
      );
    const id = await kept();
    await updating("running", "stop");
    expect(await code(await call("make", "POST"))).toEqual([409, "NODE_UPDATING"]);
    expect(await code(await call("restore", "POST", { params: { backupId: id } }))).toEqual([409, "NODE_UPDATING"]);
    expect(await NetworkBackupModel.countDocuments({})).toBe(1);
    const others: [string, string?][] = [["waiting"], ["running", "backup"], ["done"]];
    for (const waits of others) {
      await updating(...waits);
      expect((await call("restore", "POST", { params: { backupId: id } })).status, waits.join()).toBe(202);
      await vi.waitFor(async () => expect((await rowOf(id))?.restore).toMatchObject({ state: "done" }));
    }
  });

  it("with a runner that is too old, or a node that is away, is told at once", async () => {
    fake.now.fail = { on: "backups.list", error: new HttpError(409, "too old", "RUNNER_TOO_OLD") };
    expect(await code(await call("make", "POST"))).toEqual([409, "RUNNER_TOO_OLD"]);
    fake.now.fail = { on: "backups.list", error: new HostError("HOST_UNREACHABLE", "away") };
    expect(await code(await call("make", "POST"))).toEqual([503, "HOST_UNREACHABLE"]);
    expect(await NetworkBackupModel.countDocuments({})).toBe(0);
  });

  it("is only for a static service of this network", async () => {
    fake.seen = { service: lobby(node), nodeId: node };
    expect(await code(await call("make", "POST", { params: { name: "Lobby-1" } }))).toEqual([404, "SERVICE_GONE"]);
    expect(fake.now.asked).toEqual([]);
  });

  it("that fails says why, in the list and the log", async () => {
    fake.now.fail = { on: "backups.create", error: new HostError("NO_DISK_ROOM", "The node's disk has not enough free space") };
    const id = await make();
    await vi.waitFor(async () => expect(await rowOf(id)).toMatchObject({ state: "failed", error: "NO_DISK_ROOM" }));
    expect(await log()).toEqual([["CREATED", expect.objectContaining({ backup: id, result: "failed", error: "NO_DISK_ROOM" }), net.users.manager]]);
    // Another one can be made.
    await ready(await make());
  });

  it("whose node went away meanwhile is learned from the node once it is back", async () => {
    fake.now.fail = { on: "backups.create", error: new HostError("HOST_UNREACHABLE", "away") };
    const id = await make();
    // The node still makes it.
    fake.now.running = [{ backup: id, service: S, work: "create" }];
    expect(await rowOf(id)).toMatchObject({ state: "creating" });
    expect(await rowOf(id)).toMatchObject({ state: "creating" });
    fake.now.running = [];
    fake.now.keep(id, S);
    expect(await rowOf(id)).toMatchObject({ state: "ready", size: 7, saved: "saved" });
    expect((await log())[0][1]).not.toHaveProperty("result");
  });

  // The order is given again to a runner that started anew, or whose answer got lost: it says only that it had it.
  it.each(["ALREADY_TAKEN", "ANSWER_GONE"])("or a restore whose runner started anew (%s) is learned from the node", async (code) => {
    const error = () => new HttpError(502, `Node cn-1 could not do it (${code})`, code);
    fake.now.fail = { on: "backups.create", error: error() };
    const broken = await make();
    await vi.waitFor(async () => expect(await rowOf(broken)).toMatchObject({ state: "failed", error: "INTERRUPTED" }));

    const id = await kept();
    fake.now.fail = { on: "backups.restore", error: error() };
    expect((await call("restore", "POST", { params: { backupId: id } })).status).toBe(202);
    // The new runner brings it to its end.
    fake.now.running = [{ backup: id, service: S, work: "restore" }];
    expect((await rowOf(id))?.restore).toMatchObject({ state: "running", error: null });
    forgetNetworkBackups();
    expect((await rowOf(id))?.restore).toMatchObject({ state: "running", error: null });
    fake.now.running = [];
    forgetNetworkBackups();
    expect((await rowOf(id))?.restore).toMatchObject({ state: "unknown", error: null });
  });
});

describe("after a restart of the panel", () => {
  it("what the node finished is there, what it did not is not, and what it still does goes on", async () => {
    const done = await kept({ service: "A-1", state: "creating", size: 0 });
    const lost = await kept({ service: "B-1", state: "creating", size: 0 }, false);
    const goesOn = await kept({ service: "C-1", state: "creating", size: 0 }, false);
    fake.now.running = [{ backup: goesOn, service: "C-1", work: "create" }];
    const states = Object.fromEntries((await list()).backups.map((b) => [b.id, [b.state, b.error]]));
    expect(states).toEqual({ [done]: ["ready", null], [lost]: ["failed", "INTERRUPTED"], [goesOn]: ["creating", null] });
  });

  it("a restore that ended unseen is said to be unknown, one that goes on is not", async () => {
    const restore = { state: "running", at: new Date(), by: net.users.manager };
    const unseen = await kept({ restore });
    const goesOn = await kept({ restore, service: "C-1" });
    fake.now.running = [{ backup: goesOn, service: "C-1", work: "restore" }];
    const states = Object.fromEntries((await list()).backups.map((b) => [b.id, b.restore?.state]));
    expect(states).toEqual({ [unseen]: "unknown", [goesOn]: "running" });
  });
});

describe("the node's own list", () => {
  it("a backup the node has no more is missing, and there again if it comes back", async () => {
    const id = await kept({}, false);
    expect(await rowOf(id)).toMatchObject({ state: "missing" });
    expect(await code(await call("restore", "POST", { params: { backupId: id } }))).toEqual([409, "BACKUP_NOT_READY"]);
    expect(await code(await call("download", "GET", { params: { backupId: id } }))).toEqual([409, "BACKUP_NOT_READY"]);
    fake.now.keep(id, S);
    expect(await rowOf(id)).toMatchObject({ state: "ready" });
  });

  it("a backup only the node knows gets its record, but never one that is another network's", async () => {
    const other = await networkFixture();
    const theirs = await activeCloudnetNode(other.id, "cn-2");
    const foreign = await kept({ network: other.id, node: theirs });
    const stray = nextId();
    fake.now.keep(stray, S, { createdAt: Date.now() + 999 * DAY });
    const { backups } = await list();
    expect(backups.map((b) => [b.id, b.service, b.createdBy])).toEqual([[stray, S, null]]);
    expect(Date.parse(backups[0].createdAt)).toBeLessThanOrEqual(Date.now());
    expect((await NetworkBackupModel.findById(foreign).lean())!.network.toString()).toBe(other.id);
  });

  it("makes no record for a service the panel does not know on that node", async () => {
    const second = await activeCloudnetNode(net.id, "cn-2");
    await rememberStaticServices(net.id, [{ ...survival(second), name: "Other-1" }]);
    // Only cn-1 is asked; cn-2 is away.
    fake.away.add(second);
    for (const service of ["Never-1", "Other-1"]) fake.now.keep(nextId(), service);
    expect((await list()).backups).toEqual([]);
    expect(await NetworkBackupModel.countDocuments({})).toBe(0);
  });

  it("makes so many records and no more, and those go again with what it says", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mine = await kept();
    const named = (from: number) => {
      for (let i = 0; i < ADOPTED_PER_NODE_MAX + 5; i++) fake.now.keep(nextId(), S, { createdAt: from + i });
    };
    named(1000);
    await list();
    const first = await list();
    expect(first.backups).toHaveLength(ADOPTED_PER_NODE_MAX + 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("names more backups");
    // Other ids with every answer: the database does not grow with them.
    const own = fake.now.backups.get(mine)!;
    for (let round = 0; round < 3; round++) {
      fake.now.backups.clear();
      fake.now.backups.set(mine, own);
      named(10_000);
      await list();
    }
    expect(await NetworkBackupModel.countDocuments({})).toBeLessThanOrEqual(ADOPTED_PER_NODE_MAX + 1);
    fake.now.backups.clear();
    // One the panel had made is said to be missing, as ever.
    expect((await list()).backups.map((b) => [b.id, b.state])).toEqual([[mine, "missing"]]);
    warn.mockRestore();
  });

  it("is not waited for while it does not come: the records are shown, and which node did not say", async () => {
    const id = await kept();
    fake.now.fail = { on: "backups.list", error: new HttpError(409, "too old", "RUNNER_TOO_OLD") };
    const answer = await list();
    expect(answer.backups.map((b) => b.id)).toEqual([id]);
    expect(answer.problems).toEqual([{ node: "cn-1", code: "RUNNER_TOO_OLD" }]);
  });

  it("is asked for once for many who look at the same time", async () => {
    await Promise.all([1, 2, 3].map(() => call("all", "GET")));
    expect(fake.now.asked.filter((a) => a === "backups.list")).toHaveLength(1);
  });
});

describe("the list", () => {
  it("is of one service where one is named, the newest first", async () => {
    const old = await kept({ createdAt: new Date(Date.now() - DAY) });
    const young = await kept();
    await kept({ service: "Other-1" });
    expect((await list({ service: S })).backups.map((b) => b.id)).toEqual([young, old]);
    expect((await list()).backups).toHaveLength(3);
    expect((await call("all", "GET", { query: { service: "../x" } })).status).toBe(404);
  });
});

describe("restoring", () => {
  it("answers at once, and the list says how it went", async () => {
    const id = await kept();
    expect((await call("restore", "POST", { params: { backupId: id } })).status).toBe(202);
    await vi.waitFor(async () => expect((await rowOf(id))?.restore).toMatchObject({ state: "done", started: true, error: null }));
    expect(await log()).toEqual([["RESTORED", expect.objectContaining({ backup: id, service: S, madeAt: expect.any(Date) }), net.users.manager]]);
  });

  it("says what the node gave up on after it, until the node says that no more", async () => {
    const id = await kept({ restore: { state: "done", at: new Date(), by: net.users.manager, started: false } });
    fake.now.left = [{ backup: id, service: S, start: true, maintenance: "Survival" }];
    expect((await rowOf(id))?.restore).toMatchObject({ state: "done", left: { start: true, maintenance: "Survival" } });
    fake.now.left = [{ backup: id, service: "Other-1", start: true, maintenance: null }];
    expect((await rowOf(id))?.restore?.left).toBeNull();
  });

  it("that fails says so, and that of a backup in the middle of one is refused", async () => {
    const id = await kept();
    let free!: () => void;
    fake.now.hold = { on: "backups.restore", until: new Promise((resolve) => (free = resolve)) };
    fake.now.fail = { on: "backups.restore", error: new HostError("BACKUP_BUSY", "The service did not stop") };
    expect((await call("restore", "POST", { params: { backupId: id } })).status).toBe(202);
    for (const [route, method] of [["restore", "POST"], ["one", "DELETE"]] as const) {
      expect(await code(await call(route, method, { params: { backupId: id } }))).toEqual([409, "BACKUP_BUSY"]);
    }
    free();
    await vi.waitFor(async () => expect((await rowOf(id))?.restore).toMatchObject({ state: "failed", error: "BACKUP_BUSY" }));
    expect((await log()).map(([action, d]) => [action, d.result])).toEqual([["RESTORED", "failed"]]);
  });

  it("goes into the service on the node the backup is on, and nowhere else", async () => {
    const id = await kept();
    const { NetworkServiceModel } = await import("@/lib/db/models/network-service");
    const elsewhere = await NodeModel.create({
      name: "cn-9", state: "revoked", publicKey: "k", createdBy: net.users.owner, role: "cloudnet", network: net.id, runnerVersion: "1", runnerProtocol: 5,
    });
    await NetworkServiceModel.updateOne({ network: net.id, name: S }, { node: elsewhere._id });
    expect(await code(await call("restore", "POST", { params: { backupId: id } }))).toEqual([409, "BACKUP_ON_OTHER_NODE"]);
    expect(fake.now.asked).toEqual([]);
    expect(await log()).toEqual([]);
  });
});

describe("deleting", () => {
  it("removes the archive, then the record, in the log", async () => {
    const id = await kept();
    expect((await call("one", "DELETE", { params: { backupId: id } })).status).toBe(204);
    expect(fake.now.backups.size).toBe(0);
    expect((await list()).backups).toEqual([]);
    expect((await log()).map(([action, d]) => [action, d.backup])).toEqual([["DELETED", id]]);
  });

  it("keeps the record where the node did not take the archive away", async () => {
    const id = await kept();
    fake.now.fail = { on: "backups.remove", error: new HostError("BACKUP_BUSY", "This backup is being downloaded") };
    expect(await code(await call("one", "DELETE", { params: { backupId: id } }))).toEqual([409, "BACKUP_BUSY"]);
    expect(await log()).toEqual([]);
    fake.away.add(node);
    expect(await code(await call("one", "DELETE", { params: { backupId: id } }))).toEqual([503, "HOST_UNREACHABLE"]);
    expect(await log()).toEqual([]);
    expect(await NetworkBackupModel.countDocuments({})).toBe(1);
  });

  it("of one on a removed node, or one that failed, is of the record", async () => {
    const failed = await kept({ state: "failed", error: "NO_DISK_ROOM" }, false);
    fake.away.add(node);
    expect((await call("one", "DELETE", { params: { backupId: failed } })).status).toBe(204);
    const id = await kept();
    await NodeModel.updateOne({ _id: node }, { state: "removed" });
    expect(await rowOf(id)).toMatchObject({ node: { name: "cn-1", reachable: false, removed: true } });
    expect(await code(await call("download", "GET", { params: { backupId: id } }))).toEqual([409, "BACKUP_NODE_REMOVED"]);
    expect((await call("one", "DELETE", { params: { backupId: id } })).status).toBe(204);
    expect((await log()).map(([action, d]) => [action, d.recordOnly])).toEqual([["DELETED", true], ["DELETED", true]]);
    expect(fake.now.asked.filter((a) => a === "backups.remove")).toEqual([]);
  });
});

describe("a node that leaves", () => {
  const revoke = () => NodeModel.updateOne({ _id: node }, { $set: { state: "revoked" } });
  const restore = () => ({ state: "running", at: new Date(), by: net.users.manager });

  it("ends what it was at: its service can be backed up on another node, and every record of it deleted", async () => {
    const making = await kept({ state: "creating", size: 0 }, false);
    const restoring = await kept({ restore: restore(), service: "Other-1" });
    expect(await countBackupsOfNode(node)).toBe(1);
    await revoke();
    await settleBackupsOfNode(node);
    const second = await activeCloudnetNode(net.id, "cn-2");
    const rows = Object.fromEntries((await list()).backups.map((b) => [b.id, [b.state, b.error, b.restore?.state ?? null]]));
    expect(rows).toEqual({ [making]: ["failed", "INTERRUPTED", null], [restoring]: ["ready", null, "unknown"] });

    await rememberStaticServices(net.id, [survival(second)]);
    fake.now = new FakeDisk();
    await ready(await make());
    for (const id of [making, restoring]) expect((await call("one", "DELETE", { params: { backupId: id } })).status).toBe(204);
  });

  it("takes no record along that still says it is at something", async () => {
    const making = await kept({ state: "creating", size: 0 }, false);
    const restoring = await kept({ restore: restore(), service: "Other-1" });
    await NodeModel.updateOne({ _id: node }, { $set: { state: "removed" } });
    for (const id of [making, restoring]) expect((await call("one", "DELETE", { params: { backupId: id } })).status).toBe(204);
    expect(await NetworkBackupModel.countDocuments({})).toBe(0);
  });

  it.each(["make", "restore"] as const)("in the middle of a job whose record was written after it left ends that too: %s", async (what) => {
    const order = what === "make" ? "backups.create" : "backups.restore";
    let free!: () => void;
    fake.now.hold = { on: order, until: new Promise((resolve) => (free = resolve)) };
    fake.now.fail = { on: order, error: new HostError("HOST_UNREACHABLE", "The node was revoked") };
    const id = what === "make" ? await make() : await kept();
    if (what === "restore") expect((await call("restore", "POST", { params: { backupId: id } })).status).toBe(202);
    await revoke();
    free();
    await vi.waitFor(async () => {
      const row = await rowOf(id);
      expect(what === "make" ? row?.state : row?.restore?.state).toBe(what === "make" ? "failed" : "unknown");
    });
    expect((await log()).map(([, d]) => d.result)).toEqual([what === "make" ? "failed" : "unknown"]);
  });
});

describe("a service with backups on another node than it is on", () => {
  it("is named with both, as long as something can be done with them", async () => {
    await kept();
    expect((await list()).elsewhere).toEqual([]);
    const second = await activeCloudnetNode(net.id, "cn-2");
    await rememberStaticServices(net.id, [survival(second)]);
    const there = [{ service: S, node: "cn-2", backupsOn: ["cn-1"] }];
    expect((await list()).elsewhere).toEqual(there);
    expect((await list({ service: S })).elsewhere).toEqual(there);
    await NodeModel.updateOne({ _id: node }, { $set: { state: "removed" } });
    expect((await list()).elsewhere).toEqual([]);
  });
});

describe("what the network keeps", () => {
  const rule = (keep: number | null, days: number | null) => NetworkModel.updateOne({ _id: net.id }, { $set: { backupRule: { keep, days } } });
  const ids = async () => (await list()).backups.map((b) => b.id);
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  it("is everything until somebody says otherwise", async () => {
    const old = await kept({ createdAt: ago(3000) });
    const id = await make();
    await ready(id);
    expect(await ids()).toEqual([id, old]);
  });

  it("is so many of each service, the newest, and the one just made is one of them", async () => {
    await rule(2, null);
    const [, , b1] = [await kept({ createdAt: ago(3) }), await kept({ createdAt: ago(2) }), await kept({ createdAt: ago(1) })];
    const other = await kept({ createdAt: ago(9), service: "Other-1" });
    const id = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([id, b1, other]));
    expect([...fake.now.backups.keys()].sort()).toEqual([id, b1, other].sort());
    const deleted = (await log()).filter(([action]) => action === "DELETED");
    expect(deleted).toHaveLength(2);
    expect(deleted.every(([, d, actor]) => d.byRule === true && actor === net.users.manager)).toBe(true);
  });

  it("is so many on each node: what is made on one deletes nothing on another", async () => {
    await rule(1, 5);
    const good = [await kept({ createdAt: ago(9) }), await kept({ createdAt: ago(2) })];
    const second = await activeCloudnetNode(net.id, "cn-2");
    // CloudNet started it there, with an empty folder.
    await rememberStaticServices(net.id, [survival(second)]);
    const there = await kept({ node: second, createdAt: ago(1) });
    const id = await make();
    await vi.waitFor(async () => expect(await NetworkBackupModel.exists({ _id: there })).toBeNull());
    expect((await NetworkBackupModel.find({}).lean()).map((b) => b._id.toString()).sort()).toEqual([...good, id].sort());
  });

  it("is not filled by backups the node alone speaks of: they push out none the panel made", async () => {
    await rule(2, null);
    const mine = await kept({ createdAt: ago(2) });
    const strays = [nextId(), nextId(), nextId()];
    for (const stray of strays) fake.now.keep(stray, S, { createdAt: Date.now() + DAY });
    expect(await ids()).toHaveLength(4);
    const id = await make();
    await ready(id);
    await vi.waitFor(async () => expect((await log()).length).toBeGreaterThan(0));
    expect(await ids()).toEqual(expect.arrayContaining([id, mine]));
    expect(fake.now.backups.has(mine)).toBe(true);
    // Once enough that the panel made are newer, they go like any other.
    await NetworkBackupModel.updateMany({ createdBy: null }, { $set: { saved: "saved" } });
    await NetworkBackupModel.collection.updateMany({ createdBy: null }, { $set: { createdAt: ago(3) } });
    const last = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([last, id]));
  });

  it("is also the last one the server did confirm, while it does not confirm the new ones", async () => {
    await rule(1, 5);
    await kept({ createdAt: ago(9) });
    const confirmed = await kept({ createdAt: ago(8) });
    const doubtful = await kept({ createdAt: ago(1), saved: "unconfirmed" });
    fake.now.made = { ...MADE, saved: "unconfirmed" };
    const id = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([id, confirmed]));
    expect(fake.now.backups.has(doubtful)).toBe(false);
    // And goes once there is another one.
    fake.now.made = MADE;
    const good = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([good]));
  });

  it("is one at least: the one just made never goes", async () => {
    await rule(1, 1);
    await kept({ createdAt: ago(0.5) });
    const id = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([id]));
  });

  it("is so many days, of the service a backup was just made of: the last of another one stays", async () => {
    await rule(null, 7);
    await kept({ createdAt: ago(8) });
    const b2 = await kept({ createdAt: ago(6) });
    const other = await kept({ createdAt: ago(400), service: "Other-1" });
    const id = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([id, b2, other]));
  });

  it("is also one that is being restored, or downloaded", async () => {
    await rule(1, null);
    const restored = await kept({ createdAt: ago(3), service: S });
    const downloaded = await kept({ createdAt: ago(2) });
    const free = await kept({ createdAt: ago(1) });
    const res = await call("download", "GET", { params: { backupId: downloaded } });
    expect(res.status).toBe(200);
    await NetworkBackupModel.updateOne({ _id: restored }, { $set: { restore: { state: "running", at: new Date(), by: net.users.manager } } });
    // Its order is this process's: what the node lists does not end it.
    globalThis.aetheraNetworkBackups!.orders.add(restored);
    expect(await code(await call("one", "DELETE", { params: { backupId: downloaded } }))).toEqual([409, "BACKUP_BUSY"]);
    const id = await make();
    await vi.waitFor(async () => expect(await ids()).toEqual([id, downloaded, restored]));
    expect(fake.now.backups.has(free)).toBe(false);
    // Once it is read to its end it is free again.
    expect(await res.text()).toBe("archive");
    expect((await call("one", "DELETE", { params: { backupId: downloaded } })).status).toBe(204);
  });

  it("goes for a backup that was finished while the panel was away as well", async () => {
    await rule(1, null);
    await kept({ createdAt: ago(1) });
    const id = await kept({ state: "creating", size: 0 });
    await list();
    expect(await ids()).toEqual([id]);
  });

  it("is said by the settings' right, in whole numbers, and logged with what it was", async () => {
    const put = (body: unknown) => call("all", "PUT", { user: net.users.admin, body });
    for (const body of [{ keep: 0, days: null }, { keep: 1.5, days: null }, { keep: "3", days: null }, { keep: 501, days: null }, { keep: null, days: 3651 }, { keep: 1 }, {}]) {
      expect(await code(await put(body))).toEqual([400, "BAD_BACKUP_RULE"]);
    }
    expect(await (await put({ keep: 5, days: 30 })).json()).toEqual({ keep: 5, days: 30 });
    expect(await (await put({ keep: 5, days: 30 })).json()).toEqual({ keep: 5, days: 30 });
    expect((await list()).rule).toEqual({ keep: 5, days: 30 });
    expect(await (await put({ keep: null, days: null })).json()).toEqual({ keep: null, days: null });
    expect((await log()).map(([action, d]) => [action, d.keep, d.days, d.from])).toEqual([
      ["RULE_CHANGED", 5, 30, { keep: null, days: null }],
      ["RULE_CHANGED", null, null, { keep: 5, days: 30 }],
    ]);
  });

  it("is not changed by someone who lost the right while the request was under way", async () => {
    const access = (await resolveNetworkAccess(net.key, net.users.admin))!;
    await NetworkModel.updateOne({ _id: net.id, "members.userId": net.users.admin }, { $set: { "members.$.role": "viewer" } });
    await expect(setBackupRule(access, net.users.admin, { keep: 1, days: null })).rejects.toMatchObject({ statusCode: 403 });
    expect((await list()).rule).toEqual({ keep: null, days: null });
    expect(await log()).toEqual([]);
  });
});

describe("downloading", () => {
  it("is the archive as a file, with its size, so that one that broke off is noticed", async () => {
    const id = await kept({ createdAt: new Date("2026-03-04T05:06:07Z") });
    expect(await (await call("download", "GET", { params: { backupId: id }, query: { check: "1" } })).json()).toEqual({ ok: true });
    const res = await call("download", "GET", { params: { backupId: id } });
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-disposition": "attachment; filename*=UTF-8''Survival-1_2026-03-04_05-06.tar.gz",
      "content-type": "application/octet-stream",
      "content-length": "7",
      "x-content-type-options": "nosniff",
    });
    expect(await res.text()).toBe("archive");
  });

  it("of an archive that is another one by now is refused", async () => {
    const id = await kept({ size: 99 });
    expect(await code(await call("download", "GET", { params: { backupId: id } }))).toEqual([409, "BACKUP_CHANGED"]);
    expect((await call("one", "DELETE", { params: { backupId: id } })).status).toBe(204);
  });

  it("that the browser gives up lets go of the backup", async () => {
    const id = await kept();
    const res = await call("download", "GET", { params: { backupId: id } });
    await res.body!.cancel();
    expect((await call("one", "DELETE", { params: { backupId: id } })).status).toBe(204);
  });
});
