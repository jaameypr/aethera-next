import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// itzg's start runs as root before it drops to the game's user. A key of a
// server's env that the dynamic loader or bash reads then (LD_PRELOAD,
// BASH_ENV, PATH, ...) would run the tenant's own code as root: anyone with
// server.settings and an upload could. Such keys are the panel's: a create or
// a save that sets one is refused, whichever way it comes.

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
const PROJECT_KEY = "envs";

/** Keys a server's env may not set, as env names them: case-sensitively. */
const RESERVED = [
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_BIND_NOW",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "IFS",
  "PATH",
  "HOME",
  "UID",
  "GID",
  "SKIP_SUDO",
  "SKIP_CHOWN_DATA",
  "BASH_FUNC_id",
  // glibc's names it keeps from setuid programs: they reach the loader of a root process.
  "GLIBC_TUNABLES",
  "GCONV_PATH",
  "LOCPATH",
  "NLSPATH",
  "HOSTALIASES",
  "RES_OPTIONS",
  "LOCALDOMAIN",
  "MALLOC_TRACE",
  "MALLOC_ARENA_MAX",
];

/**
 * Names that are not plain env names. Docker takes the text before the first
 * `=` as the name: `BASH_ENV=$(sh /data/x)` sets BASH_ENV, `PATH=/data:` sets
 * PATH with /data first (review round 2, B1).
 */
const INVALID = ["BASH_ENV=$(sh /data/x)", "BASH_FUNC_id%%", "PATH=/data:", "UID=0", "1ABC", "MY-KEY", "MOTD ", "", "A.B"];

/** Keys a server's env may set: what the image reads, and names that only look alike. */
const ALLOWED = {
  MEMORY: "4G",
  TYPE: "PAPER",
  VERSION: "1.21.4",
  MODRINTH_PROJECTS: "lithium,sodium",
  MOTD: "Hello",
  ld_preload: "lowercase is another name",
  MY_LD_PRELOAD: "not a prefix",
  PATHS: "not PATH",
  JAVA_HOME_HINT: "x",
};

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;
let root: string;
let counter = 0;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-envs-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "Envs",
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
});

async function create(env: Record<string, string>) {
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

describe("a server's env", () => {
  it("is refused with 400 ENV_KEY_RESERVED when a save sets LD_PRELOAD, and stays as it was", async () => {
    const res = await create({ MOTD: "Hi" });
    expect(res.status).toBe(201);
    const id = String(((await res.json()) as { _id: string })._id);

    const refused = await patch(id, { env: { MOTD: "Hi", LD_PRELOAD: "/data/x.so" } });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: "These environment variables are the panel's and cannot be set for a server: LD_PRELOAD",
      code: "ENV_KEY_RESERVED",
      // For the page to say it in the user's language (envCodeText).
      keys: ["LD_PRELOAD"],
    });
    expect(await storedEnv(id)).toEqual({ MOTD: "Hi" });
  });

  it.each(RESERVED)("is refused when a save or a create sets %s", async (key) => {
    const made = await create({});
    const id = String(((await made.json()) as { _id: string })._id);
    const saved = await patch(id, { env: { [key]: "x" } });
    expect(saved.status).toBe(400);
    expect(((await saved.json()) as { code: string }).code).toBe("ENV_KEY_RESERVED");

    const before = await ServerModel.countDocuments();
    const created = await create({ [key]: "x" });
    expect(created.status).toBe(400);
    expect(((await created.json()) as { code: string }).code).toBe("ENV_KEY_RESERVED");
    expect(await ServerModel.countDocuments()).toBe(before);
  });

  it("refuses the round-2 probes: a create and a save whose key holds `=`", async () => {
    const before = await ServerModel.countDocuments();
    const created = await create({ "BASH_ENV=$(sh /data/x)": "" });
    expect(created.status).toBe(400);
    expect(((await created.json()) as { code: string }).code).toBe("ENV_KEY_INVALID");
    expect(await ServerModel.countDocuments()).toBe(before);

    const made = await create({ MOTD: "Hi" });
    const id = String(((await made.json()) as { _id: string })._id);
    const saved = await patch(id, { env: { "PATH=/data:": "/usr/bin" } });
    expect(saved.status).toBe(400);
    expect(await saved.json()).toEqual({
      error:
        'These are not names of environment variables: "PATH=/data:". A name is letters, digits and underscores, and does not start with a digit',
      code: "ENV_KEY_INVALID",
      keys: ["PATH=/data:"],
    });
    expect(await storedEnv(id)).toEqual({ MOTD: "Hi" });
  });

  it.each(INVALID)("refuses the name %j on a save and a create", async (key) => {
    const made = await create({});
    const id = String(((await made.json()) as { _id: string })._id);
    const saved = await patch(id, { env: { [key]: "x" } });
    expect(saved.status).toBe(400);
    expect(((await saved.json()) as { code: string }).code).toBe("ENV_KEY_INVALID");
    const created = await create({ [key]: "x" });
    expect(created.status).toBe(400);
    expect(((await created.json()) as { code: string }).code).toBe("ENV_KEY_INVALID");
  });

  it("names every reserved key it refuses, in its text and as keys", async () => {
    const res = await create({ PATH: "/data", MOTD: "x", LD_AUDIT: "/data/a.so" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; keys: string[] };
    expect(body.error).toBe(
      "These environment variables are the panel's and cannot be set for a server: PATH, LD_AUDIT",
    );
    expect(body.keys).toEqual(["PATH", "LD_AUDIT"]);
  });

  it("takes the keys that are allowed, on create and on save", async () => {
    const res = await create(ALLOWED);
    expect(res.status).toBe(201);
    const id = String(((await res.json()) as { _id: string })._id);
    expect(await storedEnv(id)).toEqual(ALLOWED);

    const saved = await patch(id, { env: { ...ALLOWED, MEMORY: "6G" } });
    expect(saved.status).toBe(200);
    expect(await storedEnv(id)).toEqual({ ...ALLOWED, MEMORY: "6G" });
  });
});
