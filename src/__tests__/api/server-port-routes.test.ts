import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// A server is created, and its port changed, only with a port that is free:
// no other server of the host has it in its settings, and the host itself has
// nothing on it. Checked by the server, whatever the page checked before.

/** The containers Docker lists, and the ports something listens on. */
let containers: { id: string; name: string; ports: { publicPort: number; type: string }[] }[] = [];
let listening: number[] = [];

vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => containers),
  checkPortAvailable: vi.fn(async (port: number) => !listening.includes(port)),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));

vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(),
  // The panel of these tests runs on the host itself: Docker knows no
  // container that it would be, wherever the tests are run.
  getDockerClient: vi.fn(async () => ({
    getContainer: () => ({
      inspect: async () => {
        throw Object.assign(new Error("no such container"), { statusCode: 404 });
      },
    }),
  })),
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

type RouteContext = { params: Promise<Record<string, string>> };

const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECT_KEY = "ports";

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;
let root: string;
let counter = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-ports-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "Ports",
    key: PROJECT_KEY,
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  currentUser = OWNER;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
  containers = [];
  listening = [];
});

function input(overrides: Record<string, unknown> = {}) {
  return {
    name: "Survival",
    identifier: `survival-${++counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    ...overrides,
  };
}

async function create(overrides: Record<string, unknown> = {}) {
  const route = await import("@/app/api/projects/[key]/servers/route");
  return route.POST(
    new NextRequest(`http://localhost/api/projects/${PROJECT_KEY}/servers`, {
      method: "POST",
      body: JSON.stringify(input(overrides)),
    }),
    { key: PROJECT_KEY } as unknown as RouteContext,
  );
}

async function patch(serverId: string, body: Record<string, unknown>) {
  const route = await import("@/app/api/servers/[id]/route");
  return route.PATCH(
    new NextRequest(`http://localhost/api/servers/${serverId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { id: serverId } as unknown as RouteContext,
  );
}

/** A server that is there already, with these settings. */
async function existing(overrides: Record<string, unknown> = {}) {
  const res = await create(overrides);
  expect(res.status).toBe(201);
  return String(((await res.json()) as { _id: string })._id);
}

const publishing = (port: number, id = "foreign-1") => ({
  id,
  name: "someone-elses",
  ports: [{ publicPort: port, type: "tcp" }],
});

describe("POST /api/projects/[key]/servers", () => {
  it("creates a server whose ports are free", async () => {
    const res = await create({ port: 25565, rconPort: 25575 });

    expect(res.status).toBe(201);
    expect(await ServerModel.countDocuments()).toBe(1);
  });

  it("refuses a port a container on the host publishes", async () => {
    containers = [publishing(25565)];

    const res = await create({ port: 25565 });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Port 25565 is already in use on the host",
      code: "PORT_IN_USE",
    });
    expect(await ServerModel.countDocuments()).toBe(0);
  });

  it("refuses a port something on the host listens on", async () => {
    listening = [25565];

    const res = await create({ port: 25565 });

    expect(res.status).toBe(409);
    expect(await ServerModel.countDocuments()).toBe(0);
  });

  it("refuses a port another server has, even one that is stopped", async () => {
    await existing({ port: 25565, rconPort: 25575 });

    const samePort = await create({ port: 25565 });
    const itsRconPort = await create({ port: 25575 });
    const asRconPort = await create({ port: 25600, rconPort: 25565 });

    for (const res of [samePort, itsRconPort, asRconPort]) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("PORT_IN_USE");
    }
    expect(await ServerModel.countDocuments()).toBe(1);
  });

  it("refuses an RCON port that is in use on the host", async () => {
    containers = [publishing(25575)];

    const res = await create({ port: 25565, rconPort: 25575 });

    expect(res.status).toBe(409);
    expect(await ServerModel.countDocuments()).toBe(0);
  });

  it.each([[0], [70000], ["25565"], [25565.5]])("refuses %j, which is not a port", async (port) => {
    const res = await create({ port });

    expect(res.status).toBe(400);
    expect(await ServerModel.countDocuments()).toBe(0);
  });

  it("leaves no folder and no record behind for a server it refused", async () => {
    containers = [publishing(25565)];
    const { stat } = await import("node:fs/promises");

    const body = input({ port: 25565, identifier: "refused" });
    const route = await import("@/app/api/projects/[key]/servers/route");
    const res = await route.POST(
      new NextRequest(`http://localhost/api/projects/${PROJECT_KEY}/servers`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { key: PROJECT_KEY } as unknown as RouteContext,
    );

    expect(res.status).toBe(409);
    await expect(stat(path.join(root, "run", `${PROJECT_KEY}-refused`))).rejects.toThrow();
  });
});

describe("PATCH /api/servers/[id]", () => {
  it("changes the port to one that is free", async () => {
    const serverId = await existing({ port: 25565 });

    const res = await patch(serverId, { port: 25566 });

    expect(res.status).toBe(200);
    expect((await ServerModel.findById(serverId))!.port).toBe(25566);
  });

  it("refuses a port a container on the host publishes", async () => {
    const serverId = await existing({ port: 25565 });
    containers = [publishing(25566)];

    const res = await patch(serverId, { port: 25566 });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Port 25566 is already in use on the host",
      code: "PORT_IN_USE",
    });
    expect((await ServerModel.findById(serverId))!.port).toBe(25565);
  });

  it("refuses a port another server has", async () => {
    await existing({ port: 25565, rconPort: 25575 });
    const serverId = await existing({ port: 25566 });

    const asPort = await patch(serverId, { port: 25565 });
    const asRconPort = await patch(serverId, { rconPort: 25575 });

    expect(asPort.status).toBe(409);
    expect(asRconPort.status).toBe(409);
    expect(await asPort.json()).toEqual({
      error: "Port 25565 is already used by another server",
      code: "PORT_IN_USE",
    });
    expect((await ServerModel.findById(serverId))!.port).toBe(25566);
    expect((await ServerModel.findById(serverId))!.rconPort).toBeUndefined();
  });

  it("does not ask about ports when none is changed", async () => {
    const serverId = await existing({ port: 25565 });
    // The server's own container publishes its port, and so would fail a check.
    containers = [publishing(25565)];

    const renamed = await patch(serverId, { name: "Renamed" });
    const samePort = await patch(serverId, { port: 25565, memory: 4096 });

    expect(renamed.status).toBe(200);
    expect(samePort.status).toBe(200);
    expect((await ServerModel.findById(serverId))!.memory).toBe(4096);
  });

  it("does not hold the server's own container against it", async () => {
    const serverId = await existing({ port: 25565 });
    await ServerModel.findByIdAndUpdate(serverId, { containerId: "own-1", status: "running" });
    // Its container publishes the RCON port already, under another setting.
    containers = [{ ...publishing(25575, "own-1"), name: "aethera-mc-own" }];

    const res = await patch(serverId, { rconPort: 25575 });

    expect(res.status).toBe(200);
    expect((await ServerModel.findById(serverId))!.rconPort).toBe(25575);
  });

  it("moves the two ports of a server about among themselves", async () => {
    const serverId = await existing({ port: 25565, rconPort: 25575 });

    const res = await patch(serverId, { port: 25575, rconPort: 25565 });

    expect(res.status).toBe(200);
  });
});

describe("the port check of the create page", () => {
  it("says what the database and Docker's container list say; the create asks the host itself", async () => {
    const { checkPortAction } = await import("@/app/(app)/actions/servers");
    await existing({ port: 25565, rconPort: 25575 });
    containers = [publishing(25580)];
    listening = [25590];

    const taken = (port: number) => ({ free: false, port, protocol: "tcp" });
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25565 })).toEqual(taken(25565));
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25575 })).toEqual(taken(25575));
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25580 })).toEqual(taken(25580));
    // A program of the host is seen by the create, not while typing.
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25590 })).toEqual({ free: true });
    expect((await create({ port: 25590 })).status).toBe(409);
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25600 })).toEqual({ free: true });
  });

  it("checks every port the server would publish: its RCON port too, and no game port when it is reached by name", async () => {
    const { checkPortAction } = await import("@/app/(app)/actions/servers");
    await existing({ port: 25565, rconPort: 25575 });
    containers = [publishing(25610)];
    const taken = (port: number) => ({ free: false, port, protocol: "tcp" });

    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25600, rconPort: 25575 })).toEqual(taken(25575));
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25600, rconPort: 25610 })).toEqual(taken(25610));
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25600, rconPort: 25620 })).toEqual({ free: true });
    // Reached by name, it publishes no game port: 25565 is not its to have.
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25565, routed: true })).toEqual({ free: true });
    expect(await checkPortAction({ projectKey: PROJECT_KEY, port: 25565, rconPort: 25575, routed: true })).toEqual(
      taken(25575),
    );
  });

  it("answers only someone who may create a server in the project", async () => {
    const { checkPortAction } = await import("@/app/(app)/actions/servers");
    const stranger = new mongoose.Types.ObjectId().toString();
    currentUser = stranger;
    try {
      await expect(checkPortAction({ projectKey: PROJECT_KEY, port: 25600 })).rejects.toThrow();
      await expect(checkPortAction({ projectKey: "no-such-project", port: 25600 })).rejects.toThrow();
    } finally {
      currentUser = OWNER;
    }
  });
});
