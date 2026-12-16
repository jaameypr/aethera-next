import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";
import { HostError } from "@/host/errors";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { FakeTemplates } from "./fake-templates";

// A template copied to the other nodes of its cluster: one fixed command
// that a person asks for, to nodes that are there, and said of which not.
// It goes to whoever CloudNet is connected to, so to nobody while one of
// those is not the network's: templates hold secrets.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeTemplates, online: new Set<string>() }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetRest: (...a: Parameters<FakeTemplates["rest"]>) => fake.now.rest(...a),
  cloudnetDiskOrder: (...a: Parameters<FakeTemplates["disk"]>) => fake.now.disk(...a),
}));
vi.mock("@/lib/nodes/presence", async (original) => ({
  ...(await original<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => fake.online.has(id),
}));

setUpNetworkDb();
const { copyTemplate, pushCommand } = await import("@/lib/networks/template-copy.service");
const { templatePlace } = await import("@/lib/networks/templates.service");
const transfers = await import("@/lib/networks/template-transfers");
const { LIVE } = await import("@/lib/networks/cluster-cloudnet");
LIVE.waitMs = 1;
const { forgetCloudnetIdentities } = await import("@/lib/networks/cloudnet-client");
const { resolveNetworkAccess } = await import("@/lib/networks/network-access");
const { ProjectLogModel } = await import("@/lib/db/models/project-log");
const { NetworkModel } = await import("@/lib/db/models/network");
const { NodeModel } = await import("@/lib/db/models/node");

const NAME = "local/Lobby/default";
const REF = { storage: "local", prefix: "Lobby", name: "default" };
let net: NetworkFixture;
let first: string;
let second: string;
let user: string;

beforeEach(async () => {
  fake.now = new FakeTemplates();
  fake.now.add(NAME, { "plugins/a.jar": "a" });
  fake.now.cluster = { "Node-2": true };
  forgetCloudnetIdentities();
  transfers.forgetTemplateTransfers();
  net = await networkFixture();
  first = await activeCloudnetNode(net.id, "cn-1");
  second = await activeCloudnetNode(net.id, "cn-2");
  await inCluster(second, "Node-2");
  fake.online = new Set([first, second]);
  user = net.users.manager;
});

const inCluster = (id: string, cloudnetId: string) =>
  NodeModel.updateOne({ _id: id }, { $set: { cluster: { state: "member", address: `10.99.0.${cloudnetId.at(-1)}`, cloudnetId } } });
const place = async (ref = REF, node = first) => templatePlace((await resolveNetworkAccess(net.key, user))!, node, ref);
const log = async () =>
  (await ProjectLogModel.find({ projectKey: `_network:${net.id}`, action: /^NETWORK_TEMPLATE/ }).sort({ _id: 1 }).lean()).map((e) => [
    e.action,
    e.details as Record<string, unknown>,
    String(e.actor),
  ] as const);

describe("the command", () => {
  it("is this one, with names that can be nothing else", () => {
    expect(pushCommand(REF)).toBe("cluster push templates local:Lobby/default");
    for (const odd of [
      { ...REF, name: "a b" }, { ...REF, name: "a\nstop" }, { ...REF, prefix: "" }, { ...REF, prefix: "a/b" }, { ...REF, name: '"x"' },
      { ...REF, storage: "s3" }, { ...REF, storage: "local --x" }, { ...REF, name: ".." },
    ]) {
      expect(() => pushCommand(odd), JSON.stringify(odd)).toThrow();
    }
  });

  it("is taken by the relay whatever a template is called", async () => {
    for (const word of ["rest", "stop", "--force", "cloudnet"]) {
      fake.now.add(`local/${word}/${word}`);
      await copyTemplate(await place({ storage: "local", prefix: word, name: word }), user);
      expect(fake.now.commands.at(-1)).toBe(`cluster push templates local:${word}/${word}`);
    }
  });
});

describe("a copy to the other nodes", () => {
  it("goes to the node the template is looked at on, once, and is in the log with where it went", async () => {
    expect(await copyTemplate(await place(), user)).toEqual({ nodes: ["cn-2"], away: [] });
    expect(fake.now.commands).toEqual(["cluster push templates local:Lobby/default"]);
    expect(await log()).toEqual([
      ["NETWORK_TEMPLATE_COPIED", expect.objectContaining({ template: NAME, nodeId: first, nodeName: "cn-1", nodes: ["cn-2"], away: [] }), user],
    ]);
  });

  it("names the nodes it does not reach: not connected, cut off without a word, or in no cluster", async () => {
    const gone = await activeCloudnetNode(net.id, "cn-gone");
    const silent = await activeCloudnetNode(net.id, "cn-silent");
    const alone = await activeCloudnetNode(net.id, "cn-alone");
    await inCluster(gone, "Node-3");
    await inCluster(silent, "Node-4");
    // CloudNet takes a node that was cut off for connected, for minutes.
    fake.now.cluster = { "Node-2": true, "Node-3": false, "Node-4": true };
    fake.now.silent.add("Node-4");
    fake.now.names.set(alone, "Node-9");
    // CloudNet reaches one whose runner is away all the same.
    fake.online = new Set([first, gone, silent, alone]);
    expect(await copyTemplate(await place(), user)).toEqual({ nodes: ["cn-2"], away: ["cn-gone", "cn-silent", "cn-alone"] });
  });

  it("knows a node by the name its CloudNet says where the panel has noted none", async () => {
    await NodeModel.updateOne({ _id: second }, { $unset: { cluster: 1 } });
    fake.now.names.set(second, "Node-2");
    expect(await copyTemplate(await place(), user)).toEqual({ nodes: ["cn-2"], away: [] });
  });

  it("is refused, with nothing sent or logged, where it would reach nobody", async () => {
    fake.now.cluster = { "Node-2": false };
    await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code: "NO_OTHER_NODE" });
    await expect(copyTemplate(await place({ ...REF, storage: "s3" }), user)).rejects.toMatchObject({ code: "STORAGE_SHARED" });
    await expect(copyTemplate(await place({ ...REF, name: "none" }), user)).rejects.toMatchObject({ code: "TEMPLATE_NOT_FOUND" });
    expect(fake.now.commands).toEqual([]);
    expect(await log()).toEqual([]);
  });

  it("is not sent where a link is in the template, here or on a node it would replace it on", async () => {
    // Here CloudNet could not pack it, and say so to nobody; there it would delete what the link leads to.
    for (const [node, name] of [[first, "cn-1"], [second, "cn-2"]] as const) {
      fake.now.links = new Map([[node, ["local/templates/Lobby/default/world"]]]);
      await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_HAS_LINKS", node: name });
      fake.now.links.clear();
      fake.now.saysNothing = new Map([[node, new HostError("HELPER_UNREACHABLE", "away")]]);
      await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_LINKS_UNKNOWN", node: name });
      fake.now.saysNothing.clear();
    }
    expect(fake.now.commands).toEqual([]);
    expect(await log()).toEqual([]);
  });

  it("asks no node it does not reach for links", async () => {
    const gone = await activeCloudnetNode(net.id, "cn-gone");
    await inCluster(gone, "Node-3");
    fake.now.cluster = { "Node-2": true, "Node-3": false };
    fake.now.saysNothing.set(gone, new HostError("HOST_UNREACHABLE", "away"));
    expect(await copyTemplate(await place(), user)).toEqual({ nodes: ["cn-2"], away: ["cn-gone"] });
  });

  it("waits for no transfer here or there: half a template would be sent, or written over", async () => {
    for (const [node, code] of [[first, "TRANSFER_BUSY"], [second, "OTHER_NODE_BUSY"]] as const) {
      let end!: () => void;
      const running = transfers.asTransfer(node, { kind: "unpack", template: NAME }, () => new Promise<void>((r) => (end = r)));
      await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code });
      end();
      await running;
    }
    expect(fake.now.commands).toEqual([]);
  });

  it("is not sent once the right to it is gone, and stays in the log as failed when CloudNet does not answer", async () => {
    const at = await place();
    fake.now.onCall = async (what) => {
      if (what.endsWith("/cluster")) await NetworkModel.updateOne({ _id: net.id }, { $pull: { members: { userId: user } } });
    };
    await expect(copyTemplate(at, user)).rejects.toMatchObject({ code: "NETWORK_NOT_FOUND" });
    expect(fake.now.commands).toEqual([]);

    fake.now.onCall = null;
    user = net.users.admin;
    fake.now.fail = { on: "/command", error: new HostError("CLOUDNET_UNREACHABLE", "away") };
    await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ code: "CLOUDNET_UNREACHABLE" });
    expect((await log()).map(([, d]) => [d.result, d.error])).toEqual([["failed", "NETWORK_NOT_FOUND"], ["failed", "CLOUDNET_UNREACHABLE"]]);
  });

  it("is not sent while this node may still let a revoked one in", async () => {
    const lost = await activeCloudnetNode(net.id, "cn-lost");
    await inCluster(lost, "Node-3");
    const owing = (id: string) =>
      NodeModel.updateOne({ _id: lost }, { $set: { state: "revoked", stillPeerOf: [new mongoose.Types.ObjectId(id)] } });
    await owing(first);
    // CloudNet has not noticed, or does not say so.
    await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code: "REVOKED_NOT_SHUT_OUT" });
    expect(fake.now.commands).toEqual([]);
    expect(await log()).toEqual([]);
    // One that another node owes it to is not this one's peer any more.
    await owing(second);
    expect(await copyTemplate(await place(), user)).toEqual({ nodes: ["cn-2"], away: [] });
  });

  it("is not sent while CloudNet may be connected to a node that is no active one of this network", async () => {
    const lost = await activeCloudnetNode(net.id, "cn-lost");
    await inCluster(lost, "Node-3");
    await NodeModel.updateOne({ _id: lost }, { $set: { state: "revoked" } });
    const other = await networkFixture();
    await inCluster(await activeCloudnetNode(other.id, "foreign"), "Node-5");
    for (const [name, state] of [["Node-3", true], ["Node-5", true], ["Node-7", "SYNCING"], ["Node-7", "DISCONNECTED"], ["no name <b>", true]] as const) {
      fake.now.cluster = { "Node-2": true, [name]: state };
      await expect(copyTemplate(await place(), user), `${name} ${state}`).rejects.toMatchObject({ statusCode: 409, code: "STRANGE_NODE" });
    }
    // Heard from or not: its line may be open.
    fake.now.cluster = { "Node-2": true, "Node-7": true };
    fake.now.silent.add("Node-7");
    await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ code: "STRANGE_NODE" });
    expect(fake.now.commands).toEqual([]);
    expect(await log()).toEqual([]);
    fake.now.cluster = { "Node-2": true, "Node-7": false };
    expect(await copyTemplate(await place(), user)).toEqual({ nodes: ["cn-2"], away: [] });
  });

  it("is not sent where CloudNet does not say who it is connected to", async () => {
    fake.now.fail = { on: "/cluster", error: new HostError("CLOUDNET_UNREACHABLE", "away") };
    await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code: "PEERS_UNKNOWN" });
    fake.now.fail = null;
    fake.now.nameless = true;
    await expect(copyTemplate(await place(), user)).rejects.toMatchObject({ statusCode: 409, code: "PEERS_UNKNOWN" });
    expect(fake.now.commands).toEqual([]);
  });

  it("is looked at again right before it is sent", async () => {
    const revoked = { $set: { state: "revoked", stillPeerOf: [new mongoose.Types.ObjectId(first)] } };
    for (const [what, code] of [
      [() => NodeModel.updateOne({ _id: second }, revoked), "REVOKED_NOT_SHUT_OUT"],
      [() => void (fake.now.cluster = { "Node-2": true, "Node-7": true }), "STRANGE_NODE"],
      [() => void (fake.now.nameless = true), "PEERS_UNKNOWN"],
    ] as const) {
      await NodeModel.updateOne({ _id: second }, { $set: { state: "active" }, $unset: { stillPeerOf: 1 } });
      fake.now.cluster = { "Node-2": true };
      // Asked first of all, twice to see who is heard from, and the last time before the command.
      let asked = 0;
      const before = (await log()).length;
      fake.now.onCall = async (call) => {
        if (call.endsWith("/cluster") && ++asked === 4) await what();
      };
      await expect(copyTemplate(await place(), user), code).rejects.toMatchObject({ statusCode: 409, code });
      expect(asked).toBe(4);
      expect((await log()).slice(before).map(([, d]) => [d.result, d.error])).toEqual([["failed", code]]);
    }
    expect(fake.now.commands).toEqual([]);
  });

  it("is of a node of this network only", async () => {
    const other = await networkFixture();
    const foreign = await activeCloudnetNode(other.id, "foreign");
    fake.online.add(foreign);
    await expect(place(REF, foreign)).rejects.toMatchObject({ code: "NODE_NOT_FOUND" });
    await copyTemplate(await place(), user);
    expect((await log())[0][1]).toMatchObject({ nodes: ["cn-2"], away: [] });
  });
});
