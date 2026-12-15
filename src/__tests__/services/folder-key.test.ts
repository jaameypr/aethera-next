import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";

// A server's folder name (`<project key>-<identifier>`) is unique on its host,
// and the database keeps it so: each server carries `folderKey`
// (`<host>:<folder>`, "local" for the panel's machine) under a unique index
// that holds only where the field is set. Servers that shared a name before
// the index existed are found when the panel starts, left as they are (no
// key, nothing renamed) and listed for an admin.

vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => []),
  checkPortAvailable: vi.fn(async () => true),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({ destroy: vi.fn(async () => {}) })),
  getDockerClient: vi.fn(async () => ({
    getContainer: () => ({
      inspect: async () => {
        throw Object.assign(new Error("no such container"), { statusCode: 404 });
      },
      remove: async () => {},
      stop: async () => {},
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

// The check of the names before a create, as another panel process would
// not see this one's create: off when a test says so.
const nameCheck = vi.hoisted(() => ({ skip: false }));
vi.mock("@/lib/services/server-folders.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/services/server-folders.service")>();
  return {
    ...real,
    assertServerNamesFree: (server: Parameters<typeof real.assertServerNamesFree>[0]) =>
      nameCheck.skip ? Promise.resolve() : real.assertServerNamesFree(server),
  };
});

type RouteContext = { params: Promise<Record<string, string>> };

const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECTS = ["acme", "a", "a-b", "p"];

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let folders: typeof import("@/lib/services/server-folders.service");
let mongo: MongoMemoryServer;
let root: string;
let run: string;
let port = 31000;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-folder-key-"));
  run = path.join(root, "run");
  process.env.AETHERA_DATA_DIR = run;

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  folders = await import("@/lib/services/server-folders.service");
  await ServerModel.createIndexes();
  const { ProjectModel } = await import("@/lib/db/models/project");
  for (const key of PROJECTS) {
    await ProjectModel.collection.insertOne({
      name: key,
      key,
      owner: new mongoose.Types.ObjectId(OWNER),
      members: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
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
  await rm(run, { recursive: true, force: true });
  await mkdir(run, { recursive: true });
  nameCheck.skip = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function create(projectKey: string, identifier: string) {
  const route = await import("@/app/api/projects/[key]/servers/route");
  return route.POST(
    new NextRequest(`http://localhost/api/projects/${projectKey}/servers`, {
      method: "POST",
      body: JSON.stringify({
        name: "Server",
        identifier,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: ++port,
        memory: 1024,
      }),
    }),
    { key: projectKey } as unknown as RouteContext,
  );
}

/** A server stored before this change: no folder key, as the database has it. */
async function stored(projectKey: string, identifier: string, more: Record<string, unknown> = {}): Promise<string> {
  const { insertedId } = await ServerModel.collection.insertOne({
    name: "Stored",
    projectKey,
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: ++port,
    memory: 1024,
    status: "stopped",
    env: {},
    properties: {},
    access: [],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...more,
  });
  return insertedId.toString();
}

const keyOf = async (id: string) => (await ServerModel.findById(id).lean())?.folderKey;

describe("the folder key", () => {
  it("is the host and the folder name, the panel's machine being 'local'", () => {
    expect(folders.folderKeyOf({ projectKey: "acme", identifier: "smp" })).toBe("local:acme-smp");
    expect(folders.folderKeyOf({ projectKey: "acme", identifier: "smp", host: "local" })).toBe("local:acme-smp");
    expect(folders.folderKeyOf({ projectKey: "acme", identifier: "smp", host: "node-1" })).toBe("node-1:acme-smp");
  });
});

describe("the unique index on the folder key", () => {
  it("refuses a second server with the same folder key", async () => {
    await stored("a", "b-c", { folderKey: "local:a-b-c" });

    await expect(stored("a-b", "c", { folderKey: "local:a-b-c" })).rejects.toMatchObject({ code: 11000 });
  });

  it("takes any number of servers without one, and the same folder name on another host", async () => {
    await stored("p", "x");
    await stored("p", "y");
    await stored("a", "b-c", { folderKey: "local:a-b-c" });

    await expect(stored("a-b", "c", { host: "node-1", folderKey: "node-1:a-b-c" })).resolves.toBeTruthy();
  });
});

describe("when the panel starts", () => {
  it("gives each server whose folder name is its own on its host its key", async () => {
    const local = await stored("acme", "smp");
    const onNode = await stored("acme", "smp-two", { host: "node-1" });
    // The same folder name on two hosts is no clash.
    const sameNameElsewhere = await stored("a", "b-c", { host: "node-2" });
    const sameNameHere = await stored("a-b", "c", { host: "local" });

    const result = await folders.assignFolderKeys();

    expect(await keyOf(local)).toBe("local:acme-smp");
    expect(await keyOf(onNode)).toBe("node-1:acme-smp-two");
    expect(await keyOf(sameNameElsewhere)).toBe("node-2:a-b-c");
    expect(await keyOf(sameNameHere)).toBe("local:a-b-c");
    expect(result.shared).toEqual([]);
  });

  it("leaves servers that share a folder name without a key, renames nothing, says so and lists them", async () => {
    // `a/b-c` and `a-b/c` both have the folder `a-b-c`, from before the rule.
    const first = await stored("a", "b-c");
    const second = await stored("a-b", "c");
    const other = await stored("p", "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await folders.assignFolderKeys();

    expect(await keyOf(first)).toBeUndefined();
    expect(await keyOf(second)).toBeUndefined();
    expect(await keyOf(other)).toBe("local:p-x");
    // Nothing renamed.
    const names = (await ServerModel.find({}).sort({ projectKey: 1 }).lean()).map((s) => `${s.projectKey}/${s.identifier}`);
    expect(names).toEqual(["a/b-c", "a-b/c", "p/x"]);
    // Said in the log, and there for Admin → System.
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(/a-b-c/);
    const expected = [
      {
        host: "local",
        folder: "a-b-c",
        servers: expect.arrayContaining([
          expect.objectContaining({ id: first, projectKey: "a", identifier: "b-c" }),
          expect.objectContaining({ id: second, projectKey: "a-b", identifier: "c" }),
        ]),
      },
    ];
    expect(result.shared).toEqual(expected);
    expect(await folders.sharedFolderNames()).toEqual(expected);
  });

  it("puts right a key that no longer fits its server, and takes one from servers that share a name", async () => {
    const moved = await stored("p", "x", { host: "node-1", folderKey: "local:p-x" });
    const sharing = await stored("a", "b-c", { folderKey: "local:a-b-c" });
    await stored("a-b", "c");

    await folders.assignFolderKeys();

    expect(await keyOf(moved)).toBe("node-1:p-x");
    expect(await keyOf(sharing)).toBeUndefined();
  });

  it("builds the index, and lets a server whose name is free again have its key at the next start", async () => {
    await stored("a", "b-c");
    const second = await stored("a-b", "c");
    await folders.assignFolderKeys();

    const indexes = await ServerModel.collection.indexes();
    expect(indexes.find((index) => index.key.folderKey === 1)).toMatchObject({
      unique: true,
      partialFilterExpression: { folderKey: { $exists: true } },
    });

    await ServerModel.deleteOne({ projectKey: "a" });
    await folders.assignFolderKeys();
    expect(await keyOf(second)).toBe("local:a-b-c");
  });

  it("never fails: a write that fails is said in the log and the others go on", async () => {
    const first = await stored("acme", "one");
    const second = await stored("acme", "two");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realUpdate = ServerModel.updateOne.bind(ServerModel);
    vi.spyOn(ServerModel, "updateOne").mockImplementation(((filter: { _id?: unknown }, ...rest: unknown[]) => {
      if (String(filter?._id) === first) throw new Error("the database went away");
      return (realUpdate as (...args: unknown[]) => unknown)(filter, ...rest);
    }) as typeof ServerModel.updateOne);

    await expect(folders.assignFolderKeys()).resolves.toBeTruthy();

    expect(await keyOf(first)).toBeUndefined();
    expect(await keyOf(second)).toBe("local:acme-two");
    expect([...error.mock.calls, ...warn.mock.calls].map((call) => call.map(String).join(" ")).join("\n")).toMatch(
      /the database went away/,
    );
  });
});

describe("a server without its folder key (Admin → System)", () => {
  // A move puts a server on its new host without the key when another
  // server holds that key (a key that does not fit its own server: data
  // that is not as it should be). The database then keeps no other server
  // from the name; the next start of the panel puts both keys right.
  it("is listed with the server that holds its key, until the next start gives it its key", async () => {
    const moved = await stored("p", "x", { host: "node-1" });
    await stored("q", "y", { folderKey: "node-1:p-x" });
    await stored("acme", "smp", { folderKey: "local:acme-smp" });

    expect(await folders.serversWithoutFolderKey()).toEqual([
      {
        host: "node-1",
        folder: "p-x",
        server: expect.objectContaining({ id: moved, projectKey: "p", identifier: "x" }),
        heldBy: { projectKey: "q", identifier: "y" },
      },
    ]);

    await folders.assignFolderKeys();
    expect(await keyOf(moved)).toBe("node-1:p-x");
    expect(await folders.serversWithoutFolderKey()).toEqual([]);
  });

  it("is not listed again when it shares its folder name: those are listed as shared", async () => {
    await stored("a", "b-c");
    await stored("a-b", "c");

    expect(await folders.serversWithoutFolderKey()).toEqual([]);
    expect(await folders.sharedFolderNames()).toHaveLength(1);
  });

  it("is listed without a holder when no other server holds its key", async () => {
    const left = await stored("p", "z", { status: "running" });

    expect(await folders.serversWithoutFolderKey()).toEqual([
      {
        host: "local",
        folder: "p-z",
        server: expect.objectContaining({ id: left, projectKey: "p", identifier: "z", running: true }),
        heldBy: null,
      },
    ]);
  });
});

describe("a server the panel creates", () => {
  it("carries its folder key", async () => {
    const res = await create("acme", "smp");

    expect(res.status).toBe(201);
    const { _id } = (await res.json()) as { _id: string };
    expect(await keyOf(_id)).toBe("local:acme-smp");
  });

  it("is refused with 409 IDENTIFIER_TAKEN when another process took its folder name meanwhile", async () => {
    // The check before the insert did not see the other server (another
    // panel process, or a check with a gap): the index refuses the insert.
    await create("a", "b-c");
    nameCheck.skip = true;

    const res = await create("a-b", "c");

    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe("IDENTIFIER_TAKEN");
    expect(body.error).toMatch(/folder/);
    expect(await ServerModel.countDocuments({ projectKey: "a-b" })).toBe(0);
    // Its folder was never made: the first server's folder is the only one.
    expect(await readdir(run)).toEqual(["a-b-c"]);
  });
});
