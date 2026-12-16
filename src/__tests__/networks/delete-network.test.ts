import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";
import { networkLogKey } from "@/lib/constants/nodes";
import { FakeCluster } from "./fake-cluster";
import { saidService, saidTask } from "./cloudnet-samples";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { networkPermissionsOf } from "@/lib/networks/permissions";

// Deleting a network (#65): its owner, by its name, and only when no node is
// in it. What the panel keeps for it goes with it, also what a read of the
// network that was under way would have kept; its log stays.

const fake = vi.hoisted(() => ({
  cluster: null as FakeCluster | null,
  /** Run once while the next node is taken off the list. */
  whileRemoving: null as (() => Promise<unknown>) | null,
}));

vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>()),
  cloudnetRest: (nodeId: string, call: unknown) => fake.cluster!.rest(nodeId, call),
  cloudnetHostMetrics: (nodeId: string) => fake.cluster!.metrics(nodeId),
}));
vi.mock("@/lib/nodes/presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nodes/presence")>()),
  isOnline: (nodeId: string) => fake.cluster?.isOnline(nodeId) ?? false,
}));
vi.mock("@/lib/nodes/node.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/node.service")>();
  return {
    ...real,
    removeNode: async (...args: Parameters<typeof real.removeNode>) => {
      const removal = await real.removeNode(...args);
      await fake.whileRemoving?.();
      fake.whileRemoving = null;
      return removal;
    },
  };
});

setUpNetworkDb();

let networkRoute: typeof import("@/app/api/networks/[key]/route");
let deletionRoute: typeof import("@/app/api/networks/[key]/deletion/route");
let revokeRoute: typeof import("@/app/api/networks/[key]/nodes/[nodeId]/revoke/route");
let deleting: typeof import("@/lib/networks/delete-network");
let access: typeof import("@/lib/networks/network-access");
let state: typeof import("@/lib/networks/network-state");
let views: typeof import("@/lib/networks/service-view");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let NetworkServiceModel: typeof import("@/lib/db/models/network-service").NetworkServiceModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let f: NetworkFixture;

beforeAll(async () => {
  networkRoute = await import("@/app/api/networks/[key]/route");
  deletionRoute = await import("@/app/api/networks/[key]/deletion/route");
  revokeRoute = await import("@/app/api/networks/[key]/nodes/[nodeId]/revoke/route");
  deleting = await import("@/lib/networks/delete-network");
  access = await import("@/lib/networks/network-access");
  state = await import("@/lib/networks/network-state");
  views = await import("@/lib/networks/service-view");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  NetworkServiceModel = (await import("@/lib/db/models/network-service")).NetworkServiceModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
});

beforeEach(async () => {
  fake.cluster = new FakeCluster();
  fake.whileRemoving = null;
  f = await networkFixture();
});

afterEach(() => {
  state.forgetNetworkStates();
  vi.restoreAllMocks();
});

const NAME = "Lobby net";
const del = (user: string, body: unknown) =>
  callRoute(networkRoute.DELETE, { method: "DELETE", user, params: { key: f.key }, body });
const exists = async () => !!(await NetworkModel.exists({ _id: f.id }));
const stateOf = async (nodeId: string) => (await NodeModel.findById(nodeId).lean())?.state;
const remember = (networkId: string, name = "Survival-1", node: string | null = null) =>
  NetworkServiceModel.create({ network: networkId, name, task: "Survival", node });

async function revokedNode(name: string): Promise<string> {
  const id = await activeCloudnetNode(f.id, name);
  await NodeModel.updateOne({ _id: id }, { $set: { state: "revoked", revokedAt: new Date() } });
  return id;
}

describe("who may delete a network", () => {
  it("is its owner alone: not an admin of it, not who has every global permission", async () => {
    const admin = await del(f.users.admin, { confirm: NAME });
    expect(admin.status).toBe(403);
    expect(await admin.json()).toMatchObject({ code: "NETWORK_OWNER_ONLY" });
    for (const user of [f.users.manager, f.users.viewer]) expect((await del(user, { confirm: NAME })).status).toBe(403);
    for (const user of [f.users.superadmin, f.users.outsider]) expect((await del(user, { confirm: NAME })).status).toBe(404);
    expect(await exists()).toBe(true);
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_DELETED" })).toBe(0);
  });

  it("says before what is in the way, who loses access, and how to uninstall", async () => {
    await revokedNode("n-revoked");
    await activeCloudnetNode(f.id, "n-active");
    // In another network: not this one's business.
    await NodeModel.create({ name: "n-pending", createdBy: f.users.owner, role: "cloudnet", network: new mongoose.Types.ObjectId() });
    const get = (user: string) => callRoute(deletionRoute.GET, { method: "GET", user, params: { key: f.key } });
    const body = await (await get(f.users.owner)).json();
    expect(body).toMatchObject({ allowed: true, inTheWay: [{ name: "n-active", state: "active" }], members: 3, revoked: ["n-revoked"] });
    expect(Object.keys(body.uninstall)).toEqual(["keep", "purge"]);
    expect((await (await get(f.users.admin)).json()).allowed).toBe(false);
    expect((await get(f.users.manager)).status).toBe(403);
    expect((await get(f.users.superadmin)).status).toBe(404);
  });
});

describe("a network is deleted", () => {
  it("not while a node is in it, not by another name, and not without one", async () => {
    const nodeId = await activeCloudnetNode(f.id, "n1");
    const busy = await del(f.users.owner, { confirm: NAME });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "NETWORK_HAS_NODES" });
    expect(await stateOf(nodeId)).toBe("active");
    await NodeModel.updateOne({ _id: nodeId }, { $set: { state: "revoked" } });
    for (const confirm of ["lobby net", f.key, "", undefined, { $ne: "" }]) {
      const wrong = await del(f.users.owner, { confirm });
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({ code: "CONFIRM_NAME" });
    }
    expect((await del(f.users.owner, "[]")).status).toBe(400);
    expect(await exists()).toBe(true);
  });

  it("with its members and records, and its revoked nodes; its log and other networks stay", async () => {
    const nodeId = await revokedNode("n1");
    const { createNetwork } = await import("@/lib/networks/network.service");
    const other = await createNetwork("Other", "other-one", f.users.outsider);
    await remember(f.id);
    await remember(other.id);
    // Left by a deletion that could not finish.
    await remember(new mongoose.Types.ObjectId().toString());
    const { NetworkBackupModel } = await import("@/lib/db/models/network-backup");
    await NetworkBackupModel.deleteMany({});
    for (const network of [f.id, other.id]) await NetworkBackupModel.create({ network, service: "Survival-1", node: nodeId, state: "ready" });
    const before = await ProjectLogModel.countDocuments({ projectKey: networkLogKey(f.id) });

    expect((await del(f.users.owner, { confirm: NAME })).status).toBe(200);

    expect(await exists()).toBe(false);
    expect(await stateOf(nodeId)).toBe("removed");
    expect((await NetworkServiceModel.find().lean()).map((r) => r.network.toString())).toEqual([other.id]);
    expect((await NetworkBackupModel.find().lean()).map((r) => r.network.toString())).toEqual([other.id]);
    expect(await ProjectLogModel.countDocuments({ projectKey: networkLogKey(f.id) })).toBe(before + 1);
    expect(await ProjectLogModel.findOne({ action: "NETWORK_DELETED" }).lean()).toMatchObject({
      projectKey: networkLogKey(f.id),
      details: { networkName: NAME, networkKey: f.key, members: 3, nodes: "n1" },
    });
    expect((await del(f.users.owner, { confirm: NAME })).status).toBe(404);
    expect((await callRoute(networkRoute.GET, { method: "GET", user: f.users.admin, params: { key: f.key } })).status).toBe(404);
  });

  it("with its revoked nodes that were in its cluster", async () => {
    const ids = [await revokedNode("n1"), await revokedNode("n2")];
    await NodeModel.updateOne({ _id: ids[0] }, { $set: { cluster: { state: "member", address: "10.71.5.1", outdated: false } } });
    await NodeModel.updateOne({ _id: ids[1] }, { $set: { cluster: { state: "leaving", address: "10.71.5.2", outdated: true } } });
    expect((await del(f.users.owner, { confirm: NAME })).status).toBe(200);
    for (const id of ids) expect(await stateOf(id)).toBe("removed");
  });

  it("not when it was renamed, or given away, in the same moment", async () => {
    const owned = await access.resolveNetworkAccess(f.key, f.users.owner);
    const real = NetworkModel.deleteOne.bind(NetworkModel);
    vi.spyOn(NetworkModel, "deleteOne").mockImplementationOnce(((...args: Parameters<typeof real>) => ({
      then: (ok: (v: unknown) => void, no: (e: unknown) => void) =>
        NetworkModel.updateOne({ _id: f.id }, { $set: { name: "Other name" } })
          .then(() => real(...args))
          .then(ok, no),
    })) as never);
    await expect(deleting.deleteNetwork(owned!, f.users.owner, NAME)).rejects.toMatchObject({ code: "NETWORK_CHANGED" });
    expect(await exists()).toBe(true);
    expect(await ProjectLogModel.countDocuments({ action: "NETWORK_DELETED" })).toBe(0);
  });

  it("takes the key of a node that somebody added in the same moment", async () => {
    const owned = await access.resolveNetworkAccess(f.key, f.users.owner);
    let late = "";
    const real = NetworkModel.findById.bind(NetworkModel);
    let asked = 0;
    // After the check of the nodes: the second look at the record is for its name.
    vi.spyOn(NetworkModel, "findById").mockImplementation(((...args: Parameters<typeof real>) => {
      asked += 1;
      if (asked !== 2) return real(...args);
      const query = { select: () => query, lean: async () => ((late = await activeCloudnetNode(f.id, "late")), real(...args).lean()) };
      return query;
    }) as never);
    await deleting.deleteNetwork(owned!, f.users.owner, NAME);
    expect(late).not.toBe("");
    expect(await stateOf(late)).toBe("removed");
  });
});

describe("a read of the network that is under way while it is deleted", () => {
  /** A node whose CloudNet lists a static service, and answers when `open` is called. */
  async function heldNode(): Promise<{ nodeId: string; open: () => void; asked: Promise<void> }> {
    const nodeId = await activeCloudnetNode(f.id, "n1");
    const cluster = fake.cluster!;
    cluster.add(nodeId, "Node-1");
    cluster.tasks = [saidTask("Survival", { staticServices: true })];
    cluster.services = [saidService("Survival", { isStatic: true })];
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    let began = () => {};
    const asked = new Promise<void>((resolve) => (began = resolve));
    const real = cluster.rest;
    cluster.rest = async (id, call) => {
      const answer = await real(id, call);
      began();
      await gate;
      return answer;
    };
    return { nodeId, open, asked };
  }

  it("leaves no record, and nothing of it stays in memory", async () => {
    const held = await heldNode();
    const read = views.listNetworkServices({ id: f.id, permissions: networkPermissionsOf("owner") });
    await held.asked;
    await NodeModel.updateOne({ _id: held.nodeId }, { $set: { state: "revoked" } });
    expect((await del(f.users.owner, { confirm: NAME })).status).toBe(200);
    held.open();
    const answer = await read;
    // It did read the service: without the deletion there would be a record of it.
    expect(answer.services.map((s) => s.name)).toEqual(["Survival-1"]);
    expect(await NetworkServiceModel.countDocuments()).toBe(0);
    expect(globalThis.aetheraNetworkStates?.has(f.id)).toBe(false);
  });

  it("makes the record of a network that is there, so that the test above says something", async () => {
    const held = await heldNode();
    held.open();
    await views.listNetworkServices({ id: f.id, permissions: networkPermissionsOf("owner") });
    expect(await NetworkServiceModel.countDocuments({ network: f.id })).toBe(1);
  });

  it("is told nothing more when it watched, and its record goes when it slipped in at the last moment", async () => {
    await revokedNode("n1");
    const told = vi.fn();
    const stop = state.watchNetworkState(f.id, told);
    await state.getNetworkState(f.id);
    const before = told.mock.calls.length;
    // Between the network's end and its records': the moment the check before a write cannot cover.
    fake.whileRemoving = () => remember(f.id);
    expect((await del(f.users.owner, { confirm: NAME })).status).toBe(200);
    expect(await NetworkServiceModel.countDocuments()).toBe(0);
    expect(globalThis.aetheraNetworkStates?.has(f.id)).toBe(false);
    stop();
    expect(told.mock.calls.length).toBe(before);
  });
});

describe("the records of a network", () => {
  it("are all in the one list: a model that names a network has its line, or its reason", async () => {
    /** What names a network and does not go with it. */
    const STAYS: Record<string, string> = {
      node: "it becomes a removed one, so that its key is never taken again",
      "install-token": "it goes by itself after its time, and is of no use without its node",
    };
    const dir = path.join(process.cwd(), "src/lib/db/models");
    const naming: string[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
      const loaded = (await import(/* @vite-ignore */ pathToFileURL(path.join(dir, file)).href)) as Record<string, unknown>;
      const models = Object.values(loaded).filter((v): v is mongoose.Model<unknown> => typeof v === "function" && "schema" in v && "modelName" in v);
      const names = models.some((model) =>
        Object.entries(model.schema.paths as Record<string, mongoose.SchemaType>).some(
          ([name, type]) => /^network(Id)?$/.test(name) || (type.options as { ref?: unknown }).ref === "Network",
        ),
      );
      const own = file.replace(/\.ts$/, "");
      if (names || own.startsWith("network-")) naming.push(own);
    }
    expect(naming.sort()).toEqual([...Object.keys(deleting.RECORDS_OF_A_NETWORK), ...Object.keys(STAYS)].sort());
  });
});

describe("a node that leaves its network", () => {
  it("takes its static services with it, and leaves those of the others", async () => {
    const { UserModel } = await import("@/lib/db/models/user");
    await UserModel.updateOne({ _id: f.users.owner }, { $push: { permissions: { name: "nodes.manage", allow: true } } });
    const [leaving, staying] = [await activeCloudnetNode(f.id, "n1"), new mongoose.Types.ObjectId().toString()];
    await remember(f.id, "Survival-1", leaving);
    await remember(f.id, "Survival-2", staying);
    await remember(f.id, "Survival-3", null);
    const res = await callRoute(revokeRoute.POST, { method: "POST", user: f.users.owner, params: { key: f.key, nodeId: leaving } });
    expect(res.status).toBe(200);
    expect((await NetworkServiceModel.find().sort({ name: 1 }).lean()).map((r) => r.name)).toEqual(["Survival-2", "Survival-3"]);
  });
});
