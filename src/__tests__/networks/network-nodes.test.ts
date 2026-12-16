import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { activeCloudnetNode, callRoute, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// The nodes of a network (#57): seen by its members (a narrow row), added,
// revoked and opened up by a member who also holds the global nodes.manage.
// A node id is bound to the network in the path: a node of another network
// is 404, and nothing is sent to it and nothing is logged.

const ports = vi.hoisted(() => ({
  list: vi.fn(async () => ({ opened: [], fixed: [] })),
  open: vi.fn(async () => ({ opened: [], fixed: [] })),
  close: vi.fn(async () => ({ opened: [], fixed: [] })),
  online: { value: false },
}));

vi.mock("@/lib/nodes/setup", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/setup")>();
  return {
    ...real,
    cloudnetSetup: vi.fn(() => ({
      ready: true,
      panelUrl: "https://panel.example.com",
      runner: { version: "1.2.3", sha256: { amd64: "a".repeat(64), arm64: "b".repeat(64) } },
    })),
  };
});

vi.mock("@/lib/nodes/cloudnet.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/cloudnet.service")>();
  return { ...real, listNodePorts: ports.list, openNodePort: ports.open, closeNodePort: ports.close };
});

vi.mock("@/lib/nodes/presence", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/presence")>();
  return { ...real, isOnline: vi.fn(() => ports.online.value) };
});

setUpNetworkDb();

let nodesRoute: typeof import("@/app/api/networks/[key]/nodes/route");
let revokeRoute: typeof import("@/app/api/networks/[key]/nodes/[nodeId]/revoke/route");
let portsRoute: typeof import("@/app/api/networks/[key]/nodes/[nodeId]/ports/route");
let networkNodes: typeof import("@/lib/networks/network-nodes");
let access: typeof import("@/lib/networks/network-access");
let setup: typeof import("@/lib/nodes/setup");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;

beforeAll(async () => {
  nodesRoute = await import("@/app/api/networks/[key]/nodes/route");
  revokeRoute = await import("@/app/api/networks/[key]/nodes/[nodeId]/revoke/route");
  portsRoute = await import("@/app/api/networks/[key]/nodes/[nodeId]/ports/route");
  networkNodes = await import("@/lib/networks/network-nodes");
  access = await import("@/lib/networks/network-access");
  setup = await import("@/lib/nodes/setup");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
});

beforeEach(() => {
  ports.list.mockClear();
  ports.open.mockClear();
  ports.close.mockClear();
  ports.online.value = false;
});

const grantNodesManage = (userId: string) =>
  UserModel.updateOne({ _id: userId }, { $push: { permissions: { name: "nodes.manage", allow: true } } });

/** The fixture, and a second network owned by the fixture's outsider, with a pending node in it. */
async function twoNetworks(): Promise<{ f: NetworkFixture; otherNode: string; otherId: string }> {
  const f = await networkFixture();
  const { createNetwork } = await import("@/lib/networks/network.service");
  const other = await createNetwork("Other", "other", f.users.outsider);
  const node = await NodeModel.create({
    name: "other-node",
    createdBy: f.users.outsider,
    role: "cloudnet",
    network: other.id,
    state: "pending",
  });
  return { f, otherNode: node._id.toString(), otherId: other.id };
}

const add = (f: NetworkFixture, user: string, body: unknown) =>
  callRoute(nodesRoute.POST, { method: "POST", user, params: { key: f.key }, body });

describe("adding a node to a network", () => {
  it("is 403 for an admin of the network without nodes.manage, and adds nothing", async () => {
    const f = await networkFixture();
    expect((await add(f, f.users.admin, { name: "cn1" })).status).toBe(403);
    expect(await NodeModel.countDocuments()).toBe(0);
  });

  it("is 404 for a superadmin (nodes.manage through *) who is no member", async () => {
    const f = await networkFixture();
    const res = await add(f, f.users.superadmin, { name: "cn1" });
    expect(res.status).toBe(404);
    expect(await NodeModel.countDocuments()).toBe(0);
  });

  it("takes network.view and nodes.manage: a viewer with nodes.manage adds, an outsider with it gets 404", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.viewer);
    // network.view is all this route needs of the network; nodes.manage is the global part (Ruling 7).
    const res = await add(f, f.users.viewer, { name: "cn1" });
    expect(res.status).toBe(201);
    await grantNodesManage(f.users.outsider);
    expect((await add(f, f.users.outsider, { name: "cn2" })).status).toBe(404);
  });

  it("adds a CloudNet node in the network for an admin with nodes.manage, with the install command", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    const res = await add(f, f.users.admin, { name: "cn1" });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["command", "expiresAt", "nodeId", "nodeName"]);
    expect(body.nodeName).toBe("cn1");
    expect(body.command).toContain("--role cloudnet");
    expect(body.command).not.toContain("--proxy-port");
    expect(body.command).toMatch(/^curl -fsSL https:\/\/panel\.example\.com\/api\/nodes\/install\.sh /);
    const node = await NodeModel.findById(body.nodeId).lean();
    expect(node).toMatchObject({ role: "cloudnet", state: "pending" });
    expect(node?.network?.toString()).toBe(f.id);
  });

  it("puts another proxy port into the command, and refuses one the panel would refuse", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    for (const proxyPort of [80, 1023, 1410, 2812, 51820, 65536, 70000, "25570", 25565.5]) {
      expect({ proxyPort, status: (await add(f, f.users.admin, { name: "cn1", proxyPort })).status }).toEqual({ proxyPort, status: 400 });
    }
    expect(await NodeModel.countDocuments()).toBe(0);
    const res = await add(f, f.users.admin, { name: "cn1", proxyPort: 25570 });
    expect((await res.json()).command).toMatch(/--role cloudnet --proxy-port 25570$/);
  });

  it("makes the command for the panel's own machine, with that machine's default port, and changes nothing else (#64)", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    const command = async (body: object) => {
      const res = await add(f, f.users.admin, { name: "cn1", ...body });
      expect(res.status).toBe(201);
      return ((await res.json()).command as string).split(" -- ")[1].replace(/--token \S+ /, "");
    };
    expect(await command({ local: true })).toBe("--role cloudnet --force-local");
    expect(await command({ local: true, proxyPort: 44950 })).toBe("--role cloudnet --force-local");
    expect(await command({ local: true, proxyPort: 25565 })).toBe("--role cloudnet --force-local --proxy-port 25565");
    expect(await command({ local: false, proxyPort: 44950 })).toBe("--role cloudnet --proxy-port 44950");
    expect(await command({})).toBe("--role cloudnet");
    // A wish only: the node is marked once its runner proved to be there.
    expect((await NodeModel.findOne({ name: "cn1" }).lean())?.local).toBeUndefined();
    for (const body of [{ local: "true" }, { local: 1 }, { local: true, proxyPort: 45000 }]) {
      expect((await add(f, f.users.admin, { name: "cn1", ...body })).status).toBe(400);
    }
  });

  it("refuses the panel's own machine while a node has the place, in whichever network (#64)", async () => {
    const { f, otherNode } = await twoNetworks();
    await grantNodesManage(f.users.admin);
    const { panelEngineId } = await import("@/lib/hosts");
    await NodeModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(otherNode) },
      {
        $set: {
          state: "active",
          // Where no Docker says which it is, every mark counts.
          local: {
            engine: (await panelEngineId()) ?? "unknown",
            hosts: ["local"],
            proxyPort: 44950,
            servicePorts: [44955, 45954],
            memoryMaxMb: 4096,
            at: new Date(),
          },
        },
      },
    );
    const res = await add(f, f.users.admin, { name: "cn1", local: true });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LOCAL_NODE_EXISTS");
    expect(await NodeModel.countDocuments()).toBe(1);
    // On a machine of its own it can be added.
    expect((await add(f, f.users.admin, { name: "cn1" })).status).toBe(201);
    const list = async (key: string, user: string) =>
      (await callRoute(nodesRoute.GET, { method: "GET", user, params: { key } })).json();
    expect(await list(f.key, f.users.admin)).toMatchObject({ localPlace: "taken", nodes: [{ name: "cn1", local: false }] });
    // Its own network's members see the mark, not what it may use there.
    const own = await list("other", f.users.outsider);
    expect(own.nodes).toEqual([expect.objectContaining({ name: "other-node", local: true })]);
    expect(JSON.stringify(own)).not.toMatch(/memoryMaxMb|44950|unknown/);
    await NodeModel.updateOne({ _id: otherNode }, { $set: { state: "revoked" } });
    expect((await list(f.key, f.users.admin)).localPlace).toBe("free");
    // It is on that machine still, until it is removed.
    expect((await list("other", f.users.outsider)).nodes[0].local).toBe(true);
  });

  it("refuses a bad name and a body that is no object with 400", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    for (const body of [{ name: "Bad Name" }, {}, null, "x", [1]]) {
      expect((await add(f, f.users.admin, body)).status).toBe(400);
    }
    expect(await NodeModel.countDocuments()).toBe(0);
  });

  it("gives a pending node of the same name a new command", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    const first = await (await add(f, f.users.admin, { name: "cn1" })).json();
    const again = await add(f, f.users.admin, { name: "cn1" });
    expect(again.status).toBe(201);
    const second = await again.json();
    expect(second.nodeId).toBe(first.nodeId);
    expect(second.command).not.toBe(first.command);
    expect(await NodeModel.countDocuments()).toBe(1);
  });

  it("adds a second node to the network, and writes each to its log", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    await add(f, f.users.admin, { name: "cn1" });
    expect((await add(f, f.users.admin, { name: "cn2" })).status).toBe(201);
    const entries = await ProjectLogModel.find({ projectKey: `_network:${f.id}`, action: "NETWORK_NODE_ADDED" }).sort({ _id: 1 }).lean();
    expect(entries.map((e) => [e.actor.toString(), (e.details as { nodeName: string }).nodeName])).toEqual([
      [f.users.admin, "cn1"],
      [f.users.admin, "cn2"],
    ]);
  });

  it("refuses a node name that waits in another network with 409, and moves nothing", async () => {
    const { f } = await twoNetworks();
    await grantNodesManage(f.users.admin);
    const res = await add(f, f.users.admin, { name: "other-node" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "WAITING_OTHER_NETWORK" });
  });

  it.each(["no-cloudnet-runner", "not-https"] as const)(
    "says why nodes cannot be added while the panel is not set up (%s), with 409",
    async (reason) => {
      const f = await networkFixture();
      await grantNodesManage(f.users.admin);
      vi.mocked(setup.cloudnetSetup).mockReturnValueOnce({ ready: false, reason });
      const res = await add(f, f.users.admin, { name: "cn1" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ reason });
      expect(await NodeModel.countDocuments()).toBe(0);
    },
  );
});

describe("the nodes of a network", () => {
  it("are shown to a viewer as a narrow row, without managing them", async () => {
    const f = await networkFixture();
    await activeCloudnetNode(f.id, "cn1");
    ports.online.value = true;
    const res = await callRoute(nodesRoute.GET, { method: "GET", user: f.users.viewer, params: { key: f.key } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(Object.keys(body.nodes[0]).sort()).toEqual(["cloudnetVersion", "id", "local", "name", "online", "state"]);
    expect(body.nodes[0]).toMatchObject({ name: "cn1", state: "active", online: true, local: false });
    expect(body.canManage).toBe(false);
    expect(body).not.toHaveProperty("localPlace");
    expect(body.uninstall).toBeNull();
    expect(body.setup).toEqual({ ready: true });
  });

  it("say canManage to a member with nodes.manage, and why nodes cannot be added, without the panel's address", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.manager);
    vi.mocked(setup.cloudnetSetup).mockReturnValueOnce({ ready: false, reason: "not-https" });
    const body = await (await callRoute(nodesRoute.GET, { method: "GET", user: f.users.manager, params: { key: f.key } })).json();
    expect(body.canManage).toBe(true);
    expect(body.uninstall).toEqual({ keep: null, purge: null });
    expect(body.setup).toEqual({ ready: false, reason: "not-https" });
  });

  it("say what takes a node off its machine, to who may manage nodes", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.manager);
    vi.stubEnv("APP_PUBLIC_URL", "https://panel.example.com");
    try {
      const body = await (await callRoute(nodesRoute.GET, { method: "GET", user: f.users.manager, params: { key: f.key } })).json();
      const keep = "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --role cloudnet --uninstall";
      expect(body.uninstall).toEqual({ keep, purge: `${keep} --purge` });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leave out the nodes of other networks, and removed ones", async () => {
    const { f } = await twoNetworks();
    const id = await activeCloudnetNode(f.id, "cn1");
    expect((await networkNodes.listNodesOfNetwork(f.id)).map((n) => n.id)).toEqual([id]);
    await NodeModel.updateOne({ _id: id }, { $set: { state: "removed" } });
    expect(await networkNodes.listNodesOfNetwork(f.id)).toEqual([]);
  });

  it("are 404 to an outsider and a superadmin", async () => {
    const f = await networkFixture();
    for (const user of [f.users.outsider, f.users.superadmin]) {
      expect((await callRoute(nodesRoute.GET, { method: "GET", user, params: { key: f.key } })).status).toBe(404);
    }
  });

  it("are counted per network, with those online", async () => {
    const { f, otherId } = await twoNetworks();
    await activeCloudnetNode(f.id, "cn1");
    ports.online.value = true;
    const counts = await networkNodes.nodeCountsByNetwork();
    expect(counts.get(f.id)).toEqual({ nodes: 1, online: 1 });
    expect(counts.get(otherId)).toEqual({ nodes: 1, online: 0 });
  });
});

describe("a node of another network (review focus 5)", () => {
  it("is 404 on revoke, stays pending, and nothing is logged", async () => {
    const { f, otherNode } = await twoNetworks();
    await grantNodesManage(f.users.admin);
    const res = await callRoute(revokeRoute.POST, {
      method: "POST",
      user: f.users.admin,
      params: { key: f.key, nodeId: otherNode },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "NODE_NOT_FOUND" });
    expect((await NodeModel.findById(otherNode).lean())?.state).toBe("pending");
    expect(await ProjectLogModel.countDocuments({ action: "NODE_REVOKED" })).toBe(0);
  });

  it("is 404 for its ports, and the node is never asked", async () => {
    const { f, otherNode } = await twoNetworks();
    await grantNodesManage(f.users.admin);
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const handler = portsRoute[method];
      const res = await callRoute(handler, {
        method,
        user: f.users.admin,
        params: { key: f.key, nodeId: otherNode },
        body: method === "GET" ? undefined : { port: 25570, proto: "tcp" },
      });
      expect(res.status).toBe(404);
    }
    expect(ports.list).not.toHaveBeenCalled();
    expect(ports.open).not.toHaveBeenCalled();
    expect(ports.close).not.toHaveBeenCalled();
  });

  it("is 404 by its id in upper-case hex too, and nothing is done", async () => {
    const { f, otherNode } = await twoNetworks();
    await grantNodesManage(f.users.admin);
    const nodeId = otherNode.toUpperCase();
    expect((await callRoute(revokeRoute.POST, { method: "POST", user: f.users.admin, params: { key: f.key, nodeId } })).status).toBe(404);
    expect((await callRoute(portsRoute.GET, { method: "GET", user: f.users.admin, params: { key: f.key, nodeId } })).status).toBe(404);
    expect((await NodeModel.findById(otherNode).lean())?.state).toBe("pending");
    expect(ports.list).not.toHaveBeenCalled();
  });

  it("is 404 for an id that is no node's, or no id at all", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    for (const nodeId of [new mongoose.Types.ObjectId().toString(), "nope"]) {
      const res = await callRoute(portsRoute.GET, { method: "GET", user: f.users.admin, params: { key: f.key, nodeId } });
      expect(res.status).toBe(404);
    }
    const a = await access.resolveNetworkAccess(f.key, f.users.admin);
    await expect(networkNodes.nodeOfNetwork(a!, "nope")).rejects.toMatchObject({ statusCode: 404, code: "NODE_NOT_FOUND" });
  });
});

describe("a node of the network", () => {
  it("is revoked by an admin with nodes.manage", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    const id = await activeCloudnetNode(f.id, "cn1");
    const res = await callRoute(revokeRoute.POST, { method: "POST", user: f.users.admin, params: { key: f.key, nodeId: id } });
    expect(res.status).toBe(200);
    expect((await NodeModel.findById(id).lean())?.state).toBe("revoked");
    expect(await ProjectLogModel.countDocuments({ action: "NODE_REVOKED" })).toBe(1);
  });

  it("is the same node by its id in upper-case hex, and is asked by its canonical id", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    const id = await activeCloudnetNode(f.id, "cn1");
    const nodeId = id.toUpperCase();
    expect((await callRoute(portsRoute.GET, { method: "GET", user: f.users.admin, params: { key: f.key, nodeId } })).status).toBe(200);
    expect(ports.list).toHaveBeenCalledWith(id, expect.anything());
    const res = await callRoute(revokeRoute.POST, { method: "POST", user: f.users.admin, params: { key: f.key, nodeId } });
    expect(res.status).toBe(200);
    expect((await NodeModel.findById(id).lean())?.state).toBe("revoked");
    const entry = await ProjectLogModel.findOne({ action: "NODE_REVOKED" }).lean();
    expect((entry?.details as { nodeId?: string } | undefined)?.nodeId ?? id).toBe(id);
  });

  it("is not revoked by an admin without nodes.manage", async () => {
    const f = await networkFixture();
    const id = await activeCloudnetNode(f.id, "cn1");
    const res = await callRoute(revokeRoute.POST, { method: "POST", user: f.users.admin, params: { key: f.key, nodeId: id } });
    expect(res.status).toBe(403);
    expect((await NodeModel.findById(id).lean())?.state).toBe("active");
  });

  it("has its ports listed, opened and closed by an admin with nodes.manage", async () => {
    const f = await networkFixture();
    await grantNodesManage(f.users.admin);
    const id = await activeCloudnetNode(f.id, "cn1");
    const call = (method: "GET" | "POST" | "DELETE") =>
      callRoute(portsRoute[method], {
        method,
        user: f.users.admin,
        params: { key: f.key, nodeId: id },
        body: method === "GET" ? undefined : { port: 25570, proto: "tcp" },
      });
    expect((await call("GET")).status).toBe(200);
    expect(ports.list).toHaveBeenCalledWith(id, expect.anything());
    expect((await call("POST")).status).toBe(200);
    expect(ports.open).toHaveBeenCalledWith(id, { port: 25570, proto: "tcp" }, f.users.admin, expect.anything());
    expect((await call("DELETE")).status).toBe(200);
    expect(ports.close).toHaveBeenCalledWith(id, { port: 25570, proto: "tcp" }, f.users.admin, expect.anything());
  });
});
