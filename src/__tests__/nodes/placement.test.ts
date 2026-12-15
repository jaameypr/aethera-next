import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

// Placing a server on a node: who may (the project's owner and admins), onto
// which node (an active one open to the project), the ports of that host
// only, a blueprint that names a host, and a node's settings (nodes.manage).
// The node's side is an order channel that answers as a runner would.

const channel = vi.hoisted(() => ({
  orders: [] as { nodeId: string; type: string; args: Record<string, unknown> }[],
  answer: (_type: string, _args: Record<string, unknown>): unknown => null,
}));

vi.mock("@/lib/nodes/outbox", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/nodes/outbox")>();
  return {
    ...real,
    sendOrder: vi.fn(async (nodeId: string, type: string, args: Record<string, unknown>) => {
      channel.orders.push({ nodeId, type, args });
      return channel.answer(type, args);
    }),
  };
});

const session = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/guards", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth/guards")>();
  return { ...real, requireSession: async () => ({ userId: session.userId, roles: [] }) };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/hosts", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...real,
    getLocalHost: () => ({
      ...real.getLocalHost(),
      system: {
        ...real.getLocalHost().system,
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
let presence: typeof import("@/lib/nodes/presence");
let servers: typeof import("@/lib/services/server.service");
let blueprints: typeof import("@/lib/services/blueprint.service");
let actions: typeof import("@/app/(app)/actions/servers");
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let BlueprintModel: typeof import("@/lib/db/models/blueprint").BlueprintModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;

const OWNER = new mongoose.Types.ObjectId();
const ADMIN = new mongoose.Types.ObjectId();
const MANAGER = new mongoose.Types.ObjectId();
const OUTSIDER = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  presence = await import("@/lib/nodes/presence");
  servers = await import("@/lib/services/server.service");
  blueprints = await import("@/lib/services/blueprint.service");
  actions = await import("@/app/(app)/actions/servers");
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  BlueprintModel = (await import("@/lib/db/models/blueprint")).BlueprintModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  const { ProjectModel } = await import("@/lib/db/models/project");
  for (const key of ["proj", "other"]) {
    await ProjectModel.collection.insertOne({
      name: key,
      key,
      owner: OWNER,
      members: [
        { userId: ADMIN, role: "admin" },
        { userId: MANAGER, role: "manager" },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

function defaultAnswer(type: string): unknown {
  if (type === "ports.check") return { status: "free" };
  if (type === "textFiles.read") return { status: "missing" };
  // As the outbox reads a runner's answer: no folder of a deleted server was in the way.
  if (type === "serverDir.ensure") return { movedAside: null };
  if (type === "node.capacity") return { memory: { total: 8e9, free: 4e9 }, cores: 4, disk: { data: { total: 1e11, free: 5e10 }, backup: null } };
  return null;
}

beforeEach(async () => {
  await NodeModel.deleteMany({});
  await ServerModel.deleteMany({});
  await BlueprintModel.deleteMany({});
  await ProjectLogModel.deleteMany({});
  presence.forgetAll();
  channel.orders.length = 0;
  channel.answer = defaultAnswer;
});

async function node(name: string, fields: Record<string, unknown> = {}, online = true) {
  const doc = await NodeModel.create({ name, state: "active", createdBy: OWNER, ...fields });
  const id = doc._id.toString();
  if (online) presence.touch(id);
  return id;
}

const input = (fields: Record<string, unknown> = {}) =>
  ({
    name: "Survival",
    identifier: `s${Math.random().toString(36).slice(2, 8)}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    version: "1.21.4",
    ...fields,
  }) as never;

describe("placing a server", () => {
  it("puts it on a node open to the project, and makes its folder there", async () => {
    const nodeId = await node("berlin");
    const server = await servers.createServer("proj", input({ host: nodeId }), OWNER.toString());
    expect(server.host).toBe(nodeId);
    expect(channel.orders.find((o) => o.type === "serverDir.ensure")).toMatchObject({
      nodeId,
      args: { server: { projectKey: "proj", identifier: server.identifier } },
    });
    // The port was asked of that node.
    expect(channel.orders.find((o) => o.type === "ports.check")).toMatchObject({ nodeId, args: { port: 25565 } });
  });

  it("refuses a node that is limited to other projects", async () => {
    const nodeId = await node("berlin", { allowedProjects: ["other"] });
    await expect(servers.createServer("proj", input({ host: nodeId }), OWNER.toString())).rejects.toMatchObject({
      statusCode: 403,
      code: "NODE_NOT_OPEN",
    });
    expect(await ServerModel.countDocuments()).toBe(0);
    // Open to the project once it is on the list.
    await NodeModel.updateOne({ _id: nodeId }, { $set: { allowedProjects: ["other", "proj"] } });
    await servers.createServer("proj", input({ host: nodeId }), OWNER.toString());
  });

  it.each([
    ["a pending node", { state: "pending" }],
    ["a revoked node", { state: "revoked" }],
  ])("refuses %s", async (_what, fields) => {
    const nodeId = await node("berlin", fields);
    await expect(servers.createServer("proj", input({ host: nodeId }), OWNER.toString())).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(await ServerModel.countDocuments()).toBe(0);
  });

  it.each([["../etc"], [{ $ne: null }], [new mongoose.Types.ObjectId().toString()], [42]])(
    "refuses a host that is no node: %s",
    async (host) => {
      await expect(servers.createServer("proj", input({ host }), OWNER.toString())).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(await ServerModel.countDocuments()).toBe(0);
    },
  );

  it("refuses a node that is offline, before anything is stored", async () => {
    const nodeId = await node("berlin", {}, false);
    await expect(servers.createServer("proj", input({ host: nodeId }), OWNER.toString())).rejects.toMatchObject({
      code: "HOST_UNREACHABLE",
    });
    expect(await ServerModel.countDocuments()).toBe(0);
    expect(channel.orders).toEqual([]);
  });

  it("is refused to a member who is no owner or admin, also with a host", async () => {
    const nodeId = await node("berlin");
    session.userId = MANAGER.toString();
    await expect(actions.createServerAction({ projectKey: "proj", input: input({ host: nodeId }) })).rejects.toThrow();
    await expect(actions.listHostsAction({ projectKey: "proj" })).rejects.toThrow();
    session.userId = OUTSIDER.toString();
    await expect(actions.createServerAction({ projectKey: "proj", input: input({ host: nodeId }) })).rejects.toThrow();
    expect(await ServerModel.countDocuments()).toBe(0);
    expect(channel.orders.filter((o) => o.type === "serverDir.ensure")).toEqual([]);

    session.userId = ADMIN.toString();
    await actions.createServerAction({ projectKey: "proj", input: input({ host: nodeId }) });
    expect(await ServerModel.countDocuments({ host: nodeId })).toBe(1);
  });

  it("sends the container's environment to the node, with the modpack key", async () => {
    const nodeId = await node("berlin");
    const server = await servers.createServer(
      "proj",
      input({ host: nodeId, env: { CF_API_KEY: "key-for-modpacks", MOTD: "hi" } }),
      OWNER.toString(),
    );
    channel.orders.length = 0;
    channel.answer = (type) =>
      type === "containers.deploy" ? { containerId: "a".repeat(64), status: "running" } : defaultAnswer(type);
    await servers.startServer(server._id.toString(), OWNER.toString());
    const deploy = channel.orders.find((o) => o.type === "containers.deploy");
    expect((deploy?.args.spec as { env: Record<string, string> }).env).toMatchObject({
      CF_API_KEY: "key-for-modpacks",
      MOTD: "hi",
      EULA: "TRUE",
    });
    expect(deploy?.nodeId).toBe(nodeId);
  });
});

describe("a server whose node was revoked", () => {
  it("is deleted from the panel, its container left on that machine, and the log says so", async () => {
    const nodeId = await node("berlin");
    const made = await servers.createServer("proj", input({ host: nodeId }), OWNER.toString());
    const containerId = "c".repeat(64);
    await ServerModel.updateOne({ _id: made._id }, { $set: { containerId } });
    await NodeModel.updateOne({ _id: nodeId }, { $set: { state: "revoked" } });
    presence.forgetAll();
    channel.orders.length = 0;

    await servers.deleteServer(made._id.toString(), OWNER.toString());

    expect(await ServerModel.findById(made._id).lean()).toBeNull();
    expect(channel.orders).toEqual([]);
    const log = await ProjectLogModel.findOne({ action: "SERVER_DELETED" }).lean();
    expect(log?.details).toMatchObject({ containerLeft: containerId, reason: "The node was removed" });
  });

  it("of a node that is only away now is not deleted, so its container is not left unseen", async () => {
    const nodeId = await node("berlin");
    const made = await servers.createServer("proj", input({ host: nodeId }), OWNER.toString());
    await ServerModel.updateOne({ _id: made._id }, { $set: { containerId: "c".repeat(64) } });
    presence.forgetAll();
    await expect(servers.deleteServer(made._id.toString(), OWNER.toString())).rejects.toMatchObject({
      code: "HOST_UNREACHABLE",
    });
    expect(await ServerModel.findById(made._id).lean()).not.toBeNull();
  });
});

describe("the image of a server", () => {
  afterEach(() => {
    delete process.env.AETHERA_ALLOWED_IMAGES;
    delete process.env.NEXT_PUBLIC_MINECRAFT_IMAGE;
    delete process.env.AETHERA_MINECRAFT_IMAGE;
  });

  it("is refused when Docker would read it otherwise than the check does", async () => {
    for (const image of ["Itzg/minecraft-server", "ITZG/minecraft-server", " itzg/minecraft-server "]) {
      await expect(servers.createServer("proj", input({ image }), OWNER.toString())).rejects.toMatchObject({
        statusCode: 400,
        code: "IMAGE_NOT_ALLOWED",
      });
    }
    expect(await ServerModel.countDocuments()).toBe(0);
    const server = await servers.createServer("proj", input(), OWNER.toString());
    await expect(servers.updateServer(server._id.toString(), { image: "Itzg/minecraft-server" })).rejects.toMatchObject({
      code: "IMAGE_NOT_ALLOWED",
    });
  });

  it("of a claimed blueprint is the configured default when that is allowed, else itzg/minecraft-server", async () => {
    let port = 25610;
    const claim = async () => {
      const blueprint = await blueprints.createBlueprint("proj", { name: "B", maxRam: 4096 }, OWNER.toString());
      const { serverId } = await blueprints.initializeBlueprint(
        blueprint._id.toString(),
        input({ image: "evil/miner", port: port++ }),
        MANAGER.toString(),
      );
      return (await ServerModel.findById(serverId).lean())?.image;
    };
    process.env.AETHERA_ALLOWED_IMAGES = "ghcr.io/me/mc,ghcr.io/me/other";
    process.env.NEXT_PUBLIC_MINECRAFT_IMAGE = "ghcr.io/me/mc";
    expect(await claim()).toBe("ghcr.io/me/mc");

    delete process.env.NEXT_PUBLIC_MINECRAFT_IMAGE;
    process.env.AETHERA_MINECRAFT_IMAGE = "ghcr.io/me/other";
    expect(await claim()).toBe("ghcr.io/me/other");

    // A configured default that is not allowed is not used.
    process.env.NEXT_PUBLIC_MINECRAFT_IMAGE = "evil/miner";
    process.env.AETHERA_MINECRAFT_IMAGE = "evil/miner";
    expect(await claim()).toBe("itzg/minecraft-server");
  });

  it("is itzg/minecraft-server, or a repository the panel's settings add, on create", async () => {
    await expect(servers.createServer("proj", input({ image: "evil/miner" }), OWNER.toString())).rejects.toMatchObject({
      statusCode: 400,
      code: "IMAGE_NOT_ALLOWED",
    });
    await expect(servers.createServer("proj", input({ image: "ghcr.io/me/mc" }), OWNER.toString())).rejects.toMatchObject({
      code: "IMAGE_NOT_ALLOWED",
    });
    expect(await ServerModel.countDocuments()).toBe(0);

    process.env.AETHERA_ALLOWED_IMAGES = "ghcr.io/me/mc";
    const made = await servers.createServer("proj", input({ image: "ghcr.io/me/mc" }), OWNER.toString());
    expect(made.image).toBe("ghcr.io/me/mc");
  });

  it("is checked when it changes, and an existing server keeps the one it has", async () => {
    const server = await ServerModel.create({ ...(input() as object), projectKey: "proj", image: "old/custom", status: "stopped", access: [] });
    const id = server._id.toString();
    await expect(servers.updateServer(id, { image: "evil/miner" })).rejects.toMatchObject({
      code: "IMAGE_NOT_ALLOWED",
    });
    await servers.updateServer(id, { memory: 3072 });
    await servers.updateServer(id, { image: "old/custom" });
    expect((await ServerModel.findById(id).lean())?.image).toBe("old/custom");
    await servers.updateServer(id, { image: "itzg/minecraft-server" });
    expect((await ServerModel.findById(id).lean())?.image).toBe("itzg/minecraft-server");
  });

  it("of a claimed blueprint is the default, whatever image the claimer sends", async () => {
    process.env.AETHERA_ALLOWED_IMAGES = "ghcr.io/me/mc";
    const blueprint = await blueprints.createBlueprint("proj", { name: "B", maxRam: 4096 }, OWNER.toString());
    const { serverId } = await blueprints.initializeBlueprint(
      blueprint._id.toString(),
      input({ image: "ghcr.io/me/mc" }),
      MANAGER.toString(),
    );
    expect((await ServerModel.findById(serverId).lean())?.image).toBe("itzg/minecraft-server");
  });
});

describe("ports per host", () => {
  it("lets two hosts have the same port, never two servers of one host", async () => {
    const a = await node("berlin");
    const b = await node("paris");
    await servers.createServer("proj", input({ host: a, port: 25570 }), OWNER.toString());
    await servers.createServer("proj", input({ host: b, port: 25570 }), OWNER.toString());
    await expect(
      servers.createServer("proj", input({ host: a, port: 25570 }), OWNER.toString()),
    ).rejects.toMatchObject({ statusCode: 409, code: "PORT_IN_USE" });
    // An rcon port is a port too.
    await expect(
      servers.createServer("proj", input({ host: a, port: 25571, rconPort: 25570 }), OWNER.toString()),
    ).rejects.toMatchObject({ code: "PORT_IN_USE" });
  });

  it("refuses a port a program of the node holds", async () => {
    const nodeId = await node("berlin");
    channel.answer = (type, args) =>
      type === "ports.check" && args.port === 22 ? { status: "taken", by: "listener" } : defaultAnswer(type);
    await expect(
      servers.createServer("proj", input({ host: nodeId, port: 22 }), OWNER.toString()),
    ).rejects.toMatchObject({ code: "PORT_IN_USE", message: "Port 22 is already in use on the host" });
  });

  it("refuses the same port through the API", async () => {
    const nodeId = await node("berlin");
    await servers.createServer("proj", input({ host: nodeId, port: 25580 }), OWNER.toString());
    const { POST } = await import("@/app/api/projects/[key]/servers/route");
    const res = await POST(
      req("/api/projects/proj/servers", "POST", await headersFor(OWNER), input({ host: nodeId, port: 25580 })),
      ctx({ key: "proj" }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "PORT_IN_USE" });
  });

  it("gives one port of a host to one of two creates that ask for it at once", async () => {
    const nodeId = await node("berlin");
    const { POST } = await import("@/app/api/projects/[key]/servers/route");
    const headers = await headersFor(OWNER);
    const results = await Promise.all(
      [0, 1].map(() =>
        POST(req("/api/projects/proj/servers", "POST", headers, input({ host: nodeId, port: 25585 })), ctx({ key: "proj" })),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await ServerModel.countDocuments({ host: nodeId, port: 25585 })).toBe(1);
  });

  it("gives one port of a host to one of a create and an update that ask for it at once", async () => {
    const nodeId = await node("berlin");
    const other = await servers.createServer("proj", input({ host: nodeId, port: 25586 }), OWNER.toString());
    const results = await Promise.allSettled([
      servers.createServer("proj", input({ host: nodeId, port: 25587 }), OWNER.toString()),
      servers.updateServer(other._id.toString(), { port: 25587 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused?.reason).toMatchObject({ code: "PORT_IN_USE" });
    expect(await ServerModel.countDocuments({ host: nodeId, port: 25587 })).toBe(1);
  });

  it("checks a changed port against the servers of the same node", async () => {
    const nodeId = await node("berlin");
    await servers.createServer("proj", input({ host: nodeId, port: 25590 }), OWNER.toString());
    const second = await servers.createServer("proj", input({ host: nodeId, port: 25591 }), OWNER.toString());
    await expect(servers.updateServer(second._id.toString(), { port: 25590 })).rejects.toMatchObject({
      code: "PORT_IN_USE",
    });
  });

  it("answers the page's check for the chosen host, only to who may place there", async () => {
    const a = await node("berlin");
    const closed = await node("paris", { allowedProjects: ["other"] });
    await servers.createServer("proj", input({ host: a, port: 25600 }), OWNER.toString());
    session.userId = OWNER.toString();
    expect(await actions.checkPortAction({ projectKey: "proj", port: 25600, host: a })).toEqual({
      free: false,
      port: 25600,
      protocol: "tcp",
    });
    expect(await actions.checkPortAction({ projectKey: "proj", port: 25601, host: a })).toEqual({ free: true });
    await expect(actions.checkPortAction({ projectKey: "proj", port: 25600, host: closed })).rejects.toThrow(
      /not open to the project/,
    );
    session.userId = MANAGER.toString();
    await expect(actions.checkPortAction({ projectKey: "proj", port: 25600, host: a })).rejects.toThrow();
  });
});

describe("a blueprint that names a host", () => {
  it("can only name a node open to the project, and only its owner or admin can set it", async () => {
    const open = await node("berlin", {}, false);
    const closed = await node("paris", { allowedProjects: ["other"] });
    // A node that is away now may still be named: the server is made later.
    const blueprint = await blueprints.createBlueprint("proj", { name: "B", maxRam: 4096, host: open }, ADMIN.toString());
    expect(blueprint.host).toBe(open);
    await expect(
      blueprints.createBlueprint("proj", { name: "C", maxRam: 4096, host: closed }, OWNER.toString()),
    ).rejects.toMatchObject({ code: "NODE_NOT_OPEN" });
    await expect(
      blueprints.updateBlueprint(blueprint._id.toString(), { host: closed }, OWNER.toString()),
    ).rejects.toMatchObject({ code: "NODE_NOT_OPEN" });
    await expect(
      blueprints.createBlueprint("proj", { name: "D", maxRam: 4096, host: open }, MANAGER.toString()),
    ).rejects.toMatchObject({ statusCode: 403 });
    await blueprints.updateBlueprint(blueprint._id.toString(), { host: null }, OWNER.toString());
    expect((await BlueprintModel.findById(blueprint._id).lean())?.host).toBeUndefined();
  });

  it("puts the claimed server on its host, whatever host the claimer sends", async () => {
    const theirs = await node("berlin");
    const other = await node("paris");
    const blueprint = await blueprints.createBlueprint("proj", { name: "B", maxRam: 4096, host: theirs }, OWNER.toString());
    const { serverId } = await blueprints.initializeBlueprint(
      blueprint._id.toString(),
      input({ host: other }),
      MANAGER.toString(),
    );
    expect((await ServerModel.findById(serverId).lean())?.host).toBe(theirs);
  });

  it("gives the claimed server its own port, whatever route the claimer sends", async () => {
    // Routing a claimed server by name is not offered (spec non-goal): the host routes, the claim does not.
    const theirs = await node("berlin", { playersDomain: "berlin.example.com", runnerProtocol: 3 });
    const blueprint = await blueprints.createBlueprint("proj", { name: "B", maxRam: 4096, host: theirs }, OWNER.toString());
    const { serverId } = await blueprints.initializeBlueprint(
      blueprint._id.toString(),
      input({ port: 25690, route: { name: "lobby" } }),
      MANAGER.toString(),
    );
    const stored = await ServerModel.findById(serverId).lean();
    expect(stored?.route).toBeUndefined();
    expect(stored?.routeKey).toBeUndefined();
    expect(stored?.port).toBe(25690);
  });

  it("is not claimed onto a node that was closed to the project since", async () => {
    const nodeId = await node("berlin");
    const blueprint = await blueprints.createBlueprint("proj", { name: "B", maxRam: 4096, host: nodeId }, OWNER.toString());
    await NodeModel.updateOne({ _id: nodeId }, { $set: { allowedProjects: [] } });
    await expect(
      blueprints.initializeBlueprint(blueprint._id.toString(), input(), MANAGER.toString()),
    ).rejects.toMatchObject({ code: "NODE_NOT_OPEN" });
    expect((await BlueprintModel.findById(blueprint._id).lean())?.status).toBe("available");
  });
});

describe("a server whose container cannot have its port", () => {
  it("is in error with the page's own text, and the start says the port is in use", async () => {
    const nodeId = await node("berlin");
    const server = await servers.createServer("proj", input({ host: nodeId, port: 25610 }), OWNER.toString());
    const { OrderError } = await import("@/lib/nodes/outbox");
    channel.answer = (type) => {
      if (type === "containers.deploy") {
        throw new OrderError(
          "The node could not do it",
          "FAILED",
          "driver failed programming external connectivity on endpoint x: Bind for 0.0.0.0:25610 failed: port is already allocated",
        );
      }
      return defaultAnswer(type);
    };
    await expect(servers.startServer(server._id.toString(), OWNER.toString())).rejects.toMatchObject({
      statusCode: 409,
      code: "PORT_IN_USE",
      message: "Port 25610 is already in use on the host",
    });
    const after = await ServerModel.findById(server._id).lean();
    expect(after?.status).toBe("error");
    const { PORT_IN_USE_STATUS } = await import("@/host/rules/ports");
    expect(after?.containerStatus).toBe(PORT_IN_USE_STATUS);
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

let n = 0;
async function headersFor(userId: mongoose.Types.ObjectId, permissions: { name: string; allow: boolean }[] = []) {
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
  } else {
    await UserModel.collection.updateOne({ _id: userId }, { $set: { permissions } });
  }
  const { token } = await signAccessToken(userId.toString(), []);
  return { cookie: `access_token=${token}`, "content-type": "application/json" };
}

function req(path: string, method: string, headers: Record<string, string>, body?: unknown) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const ctx = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) }) as never;

describe("the hosts of a project", () => {
  it("are the panel's machine and the nodes open to it, for its owner and admins only", async () => {
    const open = await node("berlin", { address: "mc.example.com" });
    await node("paris", { allowedProjects: ["other"] });
    await node("rome", { state: "revoked" });
    const { GET } = await import("@/app/api/projects/[key]/hosts/route");

    const res = await GET(req("/api/projects/proj/hosts", "GET", await headersFor(ADMIN)), ctx({ key: "proj" }));
    expect(res.status).toBe(200);
    const hosts = (await res.json()) as { id: string; name: string | null; online: boolean; address: string | null }[];
    expect(hosts.map((h) => h.id)).toEqual(["local", open]);
    expect(hosts[1]).toMatchObject({ name: "berlin", online: true, address: "mc.example.com" });

    for (const user of [MANAGER, OUTSIDER]) {
      const refused = await GET(req("/api/projects/proj/hosts", "GET", await headersFor(user)), ctx({ key: "proj" }));
      expect(refused.status).toBe(403);
    }
  });
});

describe("a node's settings", () => {
  const MANAGE = [{ name: "nodes.manage", allow: true }];
  const OTHER_ADMIN = [
    { name: "admin.users", allow: true },
    { name: "admin.system", allow: true },
  ];

  async function patch(nodeId: string, body: unknown, permissions = MANAGE) {
    const { PATCH } = await import("@/app/api/nodes/[id]/route");
    return PATCH(req(`/api/nodes/${nodeId}`, "PATCH", await headersFor(ADMIN, permissions), body), ctx({ id: nodeId }));
  }

  it("are changed only with nodes.manage", async () => {
    const nodeId = await node("berlin");
    expect((await patch(nodeId, { address: "mc.example.com" }, OTHER_ADMIN)).status).toBe(403);
    expect((await NodeModel.findById(nodeId).lean())?.address).toBeUndefined();
  });

  it("set the players' address and which projects may use the node, and are logged", async () => {
    const nodeId = await node("berlin");
    expect((await patch(nodeId, { address: " MC.Example.com ", allowedProjects: ["proj"] })).status).toBe(204);
    let stored = await NodeModel.findById(nodeId).lean();
    expect(stored).toMatchObject({ address: "mc.example.com", allowedProjects: ["proj"] });
    expect(await ProjectLogModel.exists({ action: "NODE_CHANGED" })).toBeTruthy();

    expect((await patch(nodeId, { address: "", allowedProjects: null })).status).toBe(204);
    stored = await NodeModel.findById(nodeId).lean();
    expect(stored?.address).toBeUndefined();
    expect(stored?.allowedProjects).toBeNull();
  });

  it.each([
    ["an address that is no host name", { address: "mc.example.com/evil" }],
    ["an address with a port", { address: "mc.example.com:25565" }],
    ["an address that is not text", { address: { $set: 1 } }],
    ["a project that does not exist", { allowedProjects: ["nope"] }],
    ["projects that are not a list", { allowedProjects: "proj" }],
    ["a setting a node does not have", { state: "active" }],
    ["no object", ["address"]],
  ])("refuse %s", async (_what, body) => {
    const nodeId = await node("berlin");
    const res = await patch(nodeId, body);
    expect(res.status).toBe(400);
    expect(await ProjectLogModel.exists({ action: "NODE_CHANGED" })).toBeFalsy();
  });

  it("are refused for a revoked or unknown node", async () => {
    const revoked = await node("berlin", { state: "revoked" });
    expect((await patch(revoked, { address: "a.example.com" })).status).toBe(404);
    expect((await patch(new mongoose.Types.ObjectId().toString(), { address: "a.example.com" })).status).toBe(404);
    expect((await patch("not-an-id", { address: "a.example.com" })).status).toBe(404);
  });

  it("show in the node list with how many servers each host has", async () => {
    const nodeId = await node("berlin", { seenAddress: "203.0.113.5" });
    await servers.createServer("proj", input({ host: nodeId, port: 25620 }), OWNER.toString());
    await ServerModel.create({ ...(input({ port: 25621 }) as object), projectKey: "proj", status: "stopped", access: [] });
    const { GET } = await import("@/app/api/nodes/route");
    const body = await (await GET(req("/api/nodes", "GET", await headersFor(ADMIN, MANAGE)), ctx())).json();
    expect(body.local).toMatchObject({ serverCount: 1 });
    expect(body.nodes[0]).toMatchObject({
      name: "berlin",
      serverCount: 1,
      seenAddress: "203.0.113.5",
      address: null,
      allowedProjects: null,
    });
  });
});
