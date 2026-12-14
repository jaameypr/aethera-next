import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { AUTOPAUSE_HARDENED_TEXT } from "@/host/rules/hardening";

// The image's autopause (ENABLE_AUTOPAUSE) does not work in a hardened
// container (AETHERA_SERVER_HARDENING): its knockd cannot start. A server's
// own env is no way out of hardening, so on a host that hardens the panel
// refuses a server with it: a create, a save of its env, whichever value the
// image takes as true (409 AUTOPAUSE_HARDENED, naming the key for the page).
// A host that does not harden takes it as before: autopause works there.

vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => []),
  checkPortAvailable: vi.fn(async () => true),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));

vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(),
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

// A node is placed on without being online here: the create is refused before it is asked anything.
const NODE_HARDENED = new mongoose.Types.ObjectId().toString();
vi.mock("@/lib/nodes/node.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/nodes/node.service")>();
  return {
    ...actual,
    placementFor: async (projectKey: string, host: unknown, options?: { mustBeOnline?: boolean }) =>
      host === NODE_HARDENED ? host : actual.placementFor(projectKey, host, options),
  };
});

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
const PROJECT_KEY = "pauses";

/** Every value the image takes as true (its start-utils isTrue), as a user may write it. */
const ON = ["TRUE", "true", "True", "yes", "on", "ON", "1", " true "];
/** Values it does not take as true. */
const OFF = ["FALSE", "false", "no", "off", "0", ""];

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let NodeModel: typeof import("@/lib/db/models/node").NodeModel;
let mongo: MongoMemoryServer;
let root: string;
let counter = 0;
let savedSetting: string | undefined;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-pauses-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  NodeModel = (await import("@/lib/db/models/node")).NodeModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "Pauses",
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
  savedSetting = process.env.AETHERA_SERVER_HARDENING;
  delete process.env.AETHERA_SERVER_HARDENING;
  await ServerModel.deleteMany({});
  await NodeModel.deleteMany({});
});

afterEach(() => {
  if (savedSetting === undefined) delete process.env.AETHERA_SERVER_HARDENING;
  else process.env.AETHERA_SERVER_HARDENING = savedSetting;
});

async function create(env: Record<string, string>, extra: Record<string, unknown> = {}) {
  const route = await import("@/app/api/projects/[key]/servers/route");
  return route.POST(
    new NextRequest(`http://localhost/api/projects/${PROJECT_KEY}/servers`, {
      method: "POST",
      body: JSON.stringify({
        name: "Survival",
        identifier: `survival-${++counter}`,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 25565 + counter,
        memory: 2048,
        env,
        ...extra,
      }),
    }),
    { key: PROJECT_KEY } as unknown as RouteContext,
  );
}

async function patch(serverId: string, body: Record<string, unknown>) {
  const route = await import("@/app/api/servers/[id]/route");
  return route.PATCH(
    new NextRequest(`http://localhost/api/servers/${serverId}`, { method: "PATCH", body: JSON.stringify(body) }),
    { id: serverId } as unknown as RouteContext,
  );
}

async function storedEnv(serverId: string) {
  const doc = await ServerModel.findById(serverId).lean();
  return Object.fromEntries(Object.entries((doc?.env ?? {}) as Record<string, string>));
}

const REFUSAL = { error: AUTOPAUSE_HARDENED_TEXT, code: "AUTOPAUSE_HARDENED", keys: ["ENABLE_AUTOPAUSE"] };

/** A server on a node, as a create left it (its record only: nothing here asks the node). */
async function serverOn(node: string, env: Record<string, string> = { MOTD: "Hi" }) {
  const id = new mongoose.Types.ObjectId();
  await ServerModel.collection.insertOne({
    _id: id,
    name: "On node",
    identifier: `on-node-${++counter}`,
    projectKey: PROJECT_KEY,
    folderKey: `${node}:${PROJECT_KEY}-on-node-${counter}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 26000 + counter,
    memory: 1024,
    status: "stopped",
    host: node,
    env,
    properties: {},
    access: [],
  });
  return id.toString();
}

async function node(serverHardening?: boolean) {
  const made = await NodeModel.create({
    name: `n${++counter}`,
    state: "active",
    createdBy: new mongoose.Types.ObjectId(),
    ...(serverHardening === undefined ? {} : { serverHardening }),
  });
  return made._id.toString();
}

describe("on the panel's machine, hardened", () => {
  beforeEach(() => {
    process.env.AETHERA_SERVER_HARDENING = "true";
  });

  it.each(ON)("refuses a create with ENABLE_AUTOPAUSE=%j, and makes nothing", async (value) => {
    const before = await ServerModel.countDocuments();
    const res = await create({ MOTD: "Hi", ENABLE_AUTOPAUSE: value });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(REFUSAL);
    expect(await ServerModel.countDocuments()).toBe(before);
  });

  it.each(OFF)("takes a create with ENABLE_AUTOPAUSE=%j", async (value) => {
    const res = await create({ ENABLE_AUTOPAUSE: value });
    expect(res.status).toBe(201);
  });

  it.each(ON)("refuses a save that sets ENABLE_AUTOPAUSE=%j, and the env stays as it was", async (value) => {
    const made = await create({ MOTD: "Hi" });
    const id = String(((await made.json()) as { _id: string })._id);

    const refused = await patch(id, { env: { MOTD: "Hi", ENABLE_AUTOPAUSE: value } });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(REFUSAL);
    expect(await storedEnv(id)).toEqual({ MOTD: "Hi" });
  });

  it("takes a save that removes it, and a save of other settings of a server that has it", async () => {
    // Saved while hardening was off.
    delete process.env.AETHERA_SERVER_HARDENING;
    const made = await create({ MOTD: "Hi", ENABLE_AUTOPAUSE: "TRUE" });
    expect(made.status).toBe(201);
    const id = String(((await made.json()) as { _id: string })._id);
    process.env.AETHERA_SERVER_HARDENING = "true";

    // Its memory can be changed; only its env cannot keep autopause.
    expect((await patch(id, { memory: 1024 })).status).toBe(200);
    expect((await patch(id, { env: { MOTD: "Hi", ENABLE_AUTOPAUSE: "TRUE" } })).status).toBe(409);
    const removed = await patch(id, { env: { MOTD: "Hi" } });
    expect(removed.status).toBe(200);
    expect(await storedEnv(id)).toEqual({ MOTD: "Hi" });
  });

  it("refuses a modpack server's create with it as well", async () => {
    const res = await create(
      { ENABLE_AUTOPAUSE: "true" },
      { serverType: "modrinth", packSource: "modrinth", packReference: { projectId: "abc", slug: "pack" } },
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("AUTOPAUSE_HARDENED");
  });
});

describe("on the panel's machine, not hardened", () => {
  it.each([undefined, "false", "off"])("takes ENABLE_AUTOPAUSE on a create and a save with the setting %j", async (value) => {
    if (value !== undefined) process.env.AETHERA_SERVER_HARDENING = value;
    const made = await create({ ENABLE_AUTOPAUSE: "TRUE" });
    expect(made.status).toBe(201);
    const id = String(((await made.json()) as { _id: string })._id);
    expect(await storedEnv(id)).toEqual({ ENABLE_AUTOPAUSE: "TRUE" });
    expect((await patch(id, { env: { ENABLE_AUTOPAUSE: "on" } })).status).toBe(200);
  });
});

describe("on a node: by what its runner says, not by the panel's own setting", () => {
  it("refuses a save of ENABLE_AUTOPAUSE on a node that hardens, with the panel's own setting off", async () => {
    const id = await serverOn(await node(true));
    const refused = await patch(id, { env: { MOTD: "Hi", ENABLE_AUTOPAUSE: "yes" } });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(REFUSAL);
    expect(await storedEnv(id)).toEqual({ MOTD: "Hi" });
  });

  it("refuses a create with it on a node that hardens", async () => {
    await NodeModel.create({ _id: NODE_HARDENED, name: "hard", state: "active", createdBy: new mongoose.Types.ObjectId(), serverHardening: true });
    const before = await ServerModel.countDocuments();
    const res = await create({ ENABLE_AUTOPAUSE: "1" }, { host: NODE_HARDENED });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(REFUSAL);
    expect(await ServerModel.countDocuments()).toBe(before);
  });

  it("takes it on a node that does not harden, with the panel's own setting on", async () => {
    process.env.AETHERA_SERVER_HARDENING = "true";
    const id = await serverOn(await node(false));
    expect((await patch(id, { env: { ENABLE_AUTOPAUSE: "TRUE" } })).status).toBe(200);
  });

  it("takes it on a node whose runner has not said (one from before): that node refuses it at the start itself", async () => {
    const id = await serverOn(await node());
    expect((await patch(id, { env: { ENABLE_AUTOPAUSE: "TRUE" } })).status).toBe(200);
  });
});

describe("what else could turn autopause on", () => {
  it("no server type or pack the panel offers sets ENABLE_AUTOPAUSE in a container's env", async () => {
    const { serverEnvFromDoc } = await import("@/lib/docker/helpers");
    const { SERVER_TYPE_MAP } = await import("@/lib/config/server-types");
    const types = Object.keys(SERVER_TYPE_MAP);
    expect(types.length).toBeGreaterThan(3);
    for (const serverType of [...types, undefined]) {
      const env = serverEnvFromDoc({
        serverType,
        version: "1.21.4",
        memory: 1024,
        port: 25565,
        packReference: { slug: "pack", projectId: "1", fileId: "2", mrpackUrl: "https://example.com/p.mrpack" },
        additionalMods: [{ source: "modrinth", projectId: "lithium" }],
        env: {},
      } as never);
      expect(env, String(serverType)).not.toHaveProperty("ENABLE_AUTOPAUSE");
    }
  });
});
