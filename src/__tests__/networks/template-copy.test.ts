import { describe, it, expect, vi, beforeEach } from "vitest";
import { HostError } from "@/host/errors";
import { activeCloudnetNode, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import { FakeTemplates } from "./fake-templates";

// A template copied to the other nodes of its cluster: one fixed command
// that a person asks for, to nodes that are there, and said of which not.

const fake = vi.hoisted(() => ({ now: null as unknown as FakeTemplates, online: new Set<string>() }));
vi.mock("@/lib/nodes/cloudnet.service", () => ({
  cloudnetRest: (...a: Parameters<FakeTemplates["rest"]>) => fake.now.rest(...a),
}));
vi.mock("@/lib/nodes/presence", async (original) => ({
  ...(await original<typeof import("@/lib/nodes/presence")>()),
  isOnline: (id: string) => fake.online.has(id),
}));

setUpNetworkDb();
const { copyTemplate, pushCommand } = await import("@/lib/networks/template-copy.service");
const { templatePlace } = await import("@/lib/networks/templates.service");
const transfers = await import("@/lib/networks/template-transfers");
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

  it("names the nodes it does not reach: not connected, with a runner that is away, or in no cluster", async () => {
    const gone = await activeCloudnetNode(net.id, "cn-gone");
    const silent = await activeCloudnetNode(net.id, "cn-silent");
    const alone = await activeCloudnetNode(net.id, "cn-alone");
    await inCluster(gone, "Node-3");
    await inCluster(silent, "Node-4");
    // CloudNet takes a node that was cut off for connected, for minutes.
    fake.now.cluster = { "Node-2": true, "Node-3": false, "Node-4": true };
    fake.now.names.set(alone, "Node-9");
    fake.online = new Set([first, second, gone, alone]);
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

  it("is of a node of this network only", async () => {
    const other = await networkFixture();
    const foreign = await activeCloudnetNode(other.id, "foreign");
    fake.online.add(foreign);
    await expect(place(REF, foreign)).rejects.toMatchObject({ code: "NODE_NOT_FOUND" });
    await copyTemplate(await place(), user);
    expect((await log())[0][1]).toMatchObject({ nodes: ["cn-2"], away: [] });
  });
});
