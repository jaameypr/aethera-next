import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";

// A server's folder and container are named `<project key>-<identifier>`, and
// servers of the older naming have a folder named `<identifier>` alone. A new
// server never gets a name another server of the host has, or could have
// through the older naming: the create is refused, nothing is renamed or
// shared. The identifier is checked by the server, whatever the page checked.

vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => []),
  checkPortAvailable: vi.fn(async () => true),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));

const removed: string[] = [];
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(async () => ({
    destroy: vi.fn(async (id: string) => void removed.push(id)),
  })),
  getDockerClient: vi.fn(async () => ({
    getContainer: (id: string) => ({
      inspect: async () => {
        throw Object.assign(new Error("no such container"), { statusCode: 404 });
      },
      remove: async () => void removed.push(id),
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

type RouteContext = { params: Promise<Record<string, string>> };

const OWNER = new mongoose.Types.ObjectId().toString();
const PROJECTS = ["acme", "x", "a", "a-b", "old", "p", "q", "survival"];

let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;
let root: string;
let run: string;
let port = 30000;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-identifiers-"));
  run = path.join(root, "run");
  process.env.AETHERA_DATA_DIR = run;

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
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
  removed.length = 0;
});

async function create(projectKey: string, identifier: unknown) {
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

/** A server that is there already, created the way the panel creates one, with a world. */
async function existing(projectKey: string, identifier: string): Promise<string> {
  const res = await create(projectKey, identifier);
  expect(res.status).toBe(201);
  const folder = path.join(run, `${projectKey}-${identifier}`);
  await mkdir(path.join(folder, "world"), { recursive: true });
  await writeFile(path.join(folder, "world", "level.dat"), `world of ${projectKey}/${identifier}`);
  return String(((await res.json()) as { _id: string })._id);
}

/** Before the first release with project-scoped folders (v0.0.1). */
const BEFORE_THE_CHANGE = new Date("2026-03-01T00:00:00Z");

/** A server of the older naming: its record, and its world in a folder named after the identifier alone. */
async function legacy(projectKey: string, identifier: string): Promise<string> {
  const { insertedId } = await ServerModel.collection.insertOne({
    name: "Old",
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
    createdAt: BEFORE_THE_CHANGE,
    updatedAt: BEFORE_THE_CHANGE,
  });
  await mkdir(path.join(run, identifier, "world"), { recursive: true });
  await writeFile(path.join(run, identifier, "world", "level.dat"), `world of ${projectKey}/${identifier}`);
  return insertedId.toString();
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

const world = (folder: string) => readFile(path.join(run, folder, "world", "level.dat"), "utf8");

describe("creating a server whose names another server has, or could have", () => {
  it("lets an identifier be another server's folder name, and leaves that folder alone", async () => {
    // A new server never uses a folder of the older naming, so `x/acme-smp`
    // has only its own folder `x-acme-smp`, and `acme/smp` keeps `acme-smp`.
    await existing("acme", "smp");

    const res = await create("x", "acme-smp");

    expect(res.status).toBe(201);
    expect(await world("acme-smp")).toBe("world of acme/smp");
    expect(await readdir(path.join(run, "x-acme-smp"))).toEqual([]);
  });

  it("lets a server be created whose folder a newer server's identifier names", async () => {
    // `x/survival-smp`, made after the naming changed, never had a folder
    // `survival-smp`: `survival/smp` may have that name.
    await existing("x", "survival-smp");

    expect((await create("survival", "smp")).status).toBe(201);
  });

  it("refuses a server whose folder is the folder of an older server named after its identifier alone", async () => {
    await legacy("old", "acme-smp");

    const res = await create("acme", "smp");

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "IDENTIFIER_TAKEN" });
    expect(await world("acme-smp")).toBe("world of old/acme-smp");
    expect(await ServerModel.countDocuments({ projectKey: "acme" })).toBe(0);
  });

  it("refuses a server whose folder and container another project's server already has", async () => {
    await existing("a", "b-c");

    const res = await create("a-b", "c");

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "IDENTIFIER_TAKEN" });
    expect(await world("a-b-c")).toBe("world of a/b-c");
    expect(removed).toEqual([]);
    expect(await ServerModel.countDocuments({ projectKey: "a-b" })).toBe(0);
  });

  it("refuses the same identifier twice in one project with the same answer", async () => {
    await existing("acme", "smp");

    const res = await create("acme", "smp");

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "IDENTIFIER_TAKEN" });
    expect(await ServerModel.countDocuments({ projectKey: "acme" })).toBe(1);
  });

  it("does not say whose name it is", async () => {
    await existing("acme", "smp");

    const body = (await (await create("x", "acme-smp")).json()) as { error?: string; message?: string };

    expect(JSON.stringify(body)).not.toContain("acme/");
    expect(JSON.stringify(body)).not.toContain(OWNER);
  });

  it("still lets two projects use the same identifier", async () => {
    await existing("acme", "smp");

    const res = await create("x", "smp");

    expect(res.status).toBe(201);
    expect(await exists(path.join(run, "x-smp"))).toBe(true);
    expect(await world("acme-smp")).toBe("world of acme/smp");
  });

  it("does not take over an older server's folder when a new server has that identifier", async () => {
    await legacy("old", "smp");

    const res = await create("x", "smp");

    expect(res.status).toBe(201);
    expect(await world("smp")).toBe("world of old/smp");
    expect(await exists(path.join(run, "x-smp", "world"))).toBe(false);
  });

  it("leaves the older server its world when another project takes its identifier later", async () => {
    const old = await legacy("old", "smp");

    expect((await create("x", "smp")).status).toBe(201);

    const files = await import("@/lib/services/file.service");
    expect((await files.readFile(old, "world/level.dat")).content).toBe("world of old/smp");
    // And on its next start the folder gets the new name, as before.
    const storage = await import("@/host/local/storage");
    const { mayUseOlderFolder } = await import("@/lib/services/server-folders.service");
    await storage.ensureServerDir("old", "smp", () =>
      mayUseOlderFolder({ id: old, projectKey: "old", identifier: "smp" }),
    );
    expect(await world("old-smp")).toBe("world of old/smp");
    expect(await exists(path.join(run, "x-smp", "world"))).toBe(false);
  });

  it("gives a folder of the older naming to no server created after the change", async () => {
    // As if `smp` were left on disk by something else, and a server made
    // today, whose own folder is gone, looked for it.
    const { insertedId } = await ServerModel.collection.insertOne({
      ...(await ServerModel.collection.findOne({ _id: new mongoose.Types.ObjectId(await legacy("p", "fresh")) }))!,
      _id: new mongoose.Types.ObjectId(),
      projectKey: "q",
      createdAt: new Date(),
    });
    await ServerModel.deleteMany({ projectKey: "p" });
    const files = await import("@/lib/services/file.service");

    await expect(files.readFile(insertedId.toString(), "world/level.dat")).rejects.toThrow();
  });
});

describe("a folder that a deleted server left behind", () => {
  it("is moved aside, not taken over, when another project's server gets its name", async () => {
    const gone = await existing("a", "b-c");
    await ServerModel.deleteOne({ _id: gone });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      expect((await create("a-b", "c")).status).toBe(201);
    } finally {
      log.mockRestore();
    }

    expect(await readdir(path.join(run, "a-b-c"))).toEqual([]);
    const aside = (await readdir(run)).filter((name) => name.startsWith(".orphaned-a-b-c-"));
    expect(aside).toHaveLength(1);
    expect(await world(aside[0])).toBe("world of a/b-c");
  });

  it("is named to the one who creates the server: the answer says where it went", async () => {
    const gone = await existing("a", "b-c");
    await ServerModel.deleteOne({ _id: gone });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    let res: Response;
    try {
      res = await create("a-b", "c");
    } finally {
      log.mockRestore();
    }

    expect(res.status).toBe(201);
    const [aside] = (await readdir(run)).filter((name) => name.startsWith(".orphaned-a-b-c-"));
    const body = (await res.json()) as { _id: string; folderMovedAside?: unknown };
    expect(body.folderMovedAside).toBe(aside);
    // In the project's activity as well, with the server's creation.
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const created = await ProjectLogModel.findOne({ action: "SERVER_CREATED", "details.serverId": body._id }).lean();
    expect(created?.details).toMatchObject({ folderMovedAside: aside });
  });

  it("is not named when there was none", async () => {
    const res = await create("acme", "fresh-one");
    expect(res.status).toBe(201);
    expect((await res.json()) as Record<string, unknown>).not.toHaveProperty("folderMovedAside");
  });

  it("is moved aside as well when a server of the same name is made again in its project", async () => {
    const gone = await existing("acme", "again");
    await ServerModel.deleteOne({ _id: gone });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      expect((await create("acme", "again")).status).toBe(201);
      expect(log.mock.calls.map((call) => call.join(" ")).join("\n")).toContain(".orphaned-acme-again-");
    } finally {
      log.mockRestore();
    }

    expect(await readdir(path.join(run, "acme-again"))).toEqual([]);
  });
});

describe("a create whose folder cannot be made ready", () => {
  it("leaves no record behind, and goes through once the cause is gone", async () => {
    const gone = await existing("acme", "busy");
    await ServerModel.deleteOne({ _id: gone });
    const { getLocalHost } = await import("@/lib/hosts");
    const ensure = vi
      .spyOn(getLocalHost().serverDir, "ensure")
      .mockRejectedValueOnce(Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const failed = await create("acme", "busy");
      expect(failed.status).toBe(500);
      expect(await ServerModel.countDocuments({ projectKey: "acme", identifier: "busy" })).toBe(0);
      // The world the deleted server left is where it was.
      expect(await world("acme-busy")).toBe("world of acme/busy");
    } finally {
      ensure.mockRestore();
      error.mockRestore();
    }

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await create("acme", "busy")).status).toBe(201);
    } finally {
      log.mockRestore();
    }
    expect(await readdir(path.join(run, "acme-busy"))).toEqual([]);
  });
});

describe("two servers created at the same moment", () => {
  it("whose names meet: one is created, the other refused", async () => {
    const answers = await Promise.all([create("a", "b-c"), create("a-b", "c")]);

    expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await ServerModel.countDocuments({})).toBe(1);
  });
});

describe("the identifier rule, checked by the server", () => {
  it.each([
    ["a path", "../etc"],
    ["a slash", "a/b"],
    ["a space", "a b"],
    ["an underscore", "a_b"],
    ["a dot", "a.b"],
    ["nothing", ""],
    ["41 characters", "a".repeat(41)],
    ["not a string", 42],
    ["an object", { $ne: null }],
  ])("refuses %s", async (_what, identifier) => {
    const res = await create("x", identifier);

    expect(res.status).toBe(400);
    expect(await ServerModel.countDocuments({})).toBe(0);
  });

  it("takes an identifier of 40 characters, as the create page makes from a long name", async () => {
    const res = await create("x", "my-awesome-survival-server-season-two-xx");

    expect(res.status).toBe(201);
  });

  it("takes capitals and surrounding blanks as the database always did: lower case, trimmed", async () => {
    const res = await create("x", "  Survival-2 ");

    expect(res.status).toBe(201);
    expect(((await res.json()) as { identifier: string }).identifier).toBe("survival-2");
    expect(await exists(path.join(run, "x-survival-2"))).toBe(true);
  });

  it.each(["identifier", "projectKey"])("never changes %s of a server afterwards", async (field) => {
    const id = await existing("acme", "smp");
    const route = await import("@/app/api/servers/[id]/route");

    const res = await route.PATCH(
      new NextRequest(`http://localhost/api/servers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ [field]: "other" }),
      }),
      { id } as unknown as RouteContext,
    );

    expect(res.status).toBe(400);
    expect((await ServerModel.findById(id).lean())?.[field as "identifier"]).not.toBe("other");
  });
});

describe("a folder of the older naming", () => {
  it("is used by the one server it can belong to", async () => {
    const id = await legacy("old", "keep");
    const files = await import("@/lib/services/file.service");

    expect((await files.readFile(id, "world/level.dat")).content).toBe("world of old/keep");
  });

  it("is used by nobody when two servers could claim it, and both are named in a warning", async () => {
    const first = await legacy("p", "shared");
    await ServerModel.collection.insertOne({
      ...(await ServerModel.collection.findOne({ _id: new mongoose.Types.ObjectId(first) }))!,
      _id: new mongoose.Types.ObjectId(),
      projectKey: "q",
      port: ++port,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const files = await import("@/lib/services/file.service");

    try {
      await expect(files.readFile(first, "world/level.dat")).rejects.toThrow();
      const said = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(said).toContain("p/shared");
      expect(said).toContain("q/shared");
    } finally {
      warn.mockRestore();
    }
    expect(await world("shared")).toBe("world of p/shared");
  });

  it("is not used by a server whose own folder is another server's older one", async () => {
    // Was so before this rule: `x/acme-smp` and `acme/smp` existed together.
    await existing("acme", "smp");
    const intruder = await legacy("x", "acme-smp");
    await rm(path.join(run, "acme-smp", "world", "level.dat"));
    await writeFile(path.join(run, "acme-smp", "world", "level.dat"), "world of acme/smp");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const files = await import("@/lib/services/file.service");

    try {
      await expect(files.readFile(intruder, "world/level.dat")).rejects.toThrow();
    } finally {
      warn.mockRestore();
    }
  });

  it("is not removed with a server it does not belong to", async () => {
    await existing("acme", "smp");
    const intruder = await legacy("x", "acme-smp");
    await rm(path.join(run, "acme-smp", "world", "level.dat"));
    await writeFile(path.join(run, "acme-smp", "world", "level.dat"), "world of acme/smp");
    const { hostFor, serverRef } = await import("@/lib/hosts");
    const record = (await ServerModel.findById(intruder).lean())!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await hostFor(record).serverDir.remove(serverRef(record));
    } finally {
      warn.mockRestore();
    }

    expect(await world("acme-smp")).toBe("world of acme/smp");
  });
});

describe("the warning at the panel's start", () => {
  it("is not given for a newer server whose identifier is another's folder name", async () => {
    await existing("x", "survival-smp");
    await existing("survival", "smp");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { reportSharedServerFolders } = await import("@/lib/services/server-folders.service");

    try {
      await reportSharedServerFolders();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("servers that already share a name", () => {
  it("are left as they are, and named in a warning at the panel's start", async () => {
    await existing("a", "b-c");
    // A record from before the rule has no folder key (the database refuses a second one),
    // nor port keys.
    const { folderKey: _key, portKeys: _ports, ...first } = (await ServerModel.collection.findOne({ projectKey: "a" }))!;
    await ServerModel.collection.insertOne({
      ...first,
      _id: new mongoose.Types.ObjectId(),
      projectKey: "a-b",
      identifier: "c",
      port: ++port,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { reportSharedServerFolders } = await import("@/lib/services/server-folders.service");

    try {
      await reportSharedServerFolders();
      const said = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(said).toContain("a/b-c");
      expect(said).toContain("a-b/c");
    } finally {
      warn.mockRestore();
    }
    expect(await world("a-b-c")).toBe("world of a/b-c");
    expect(await ServerModel.countDocuments({})).toBe(2);
  });
});

describe("a folder of the older naming that two servers could claim", () => {
  it("keeps both servers from starting, and no new, empty world is made", async () => {
    const old = await legacy("old", "smp");
    // Another server of the older naming with the same identifier: the folder
    // "smp" could be either's.
    await legacy("q", "smp");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { getLocalHost } = await import("@/lib/hosts");

    try {
      await expect(
        getLocalHost().containers.deploy({ id: old, projectKey: "old", identifier: "smp" }, { image: "x" } as never),
      ).rejects.toMatchObject({
        code: "REFUSED",
        message: expect.stringMatching(/"smp" of the older naming could be this server's or server q\/smp's/),
      });
    } finally {
      warn.mockRestore();
    }

    expect(await exists(path.join(run, "old-smp"))).toBe(false);
    expect(await readdir(run)).toEqual(["smp"]);
    expect(await world("smp")).toBe("world of q/smp");
  });

  it("lets the server start once an admin gave the folder its new name", async () => {
    const old = await legacy("old", "smp");
    await legacy("q", "smp");
    const { rename } = await import("node:fs/promises");
    await rename(path.join(run, "smp"), path.join(run, "old-smp"));
    const { getLocalHost } = await import("@/lib/hosts");

    // Past the folder: the stand-in for Docker here cannot deploy.
    await expect(
      getLocalHost().containers.deploy({ id: old, projectKey: "old", identifier: "smp" }, { image: "x" } as never),
    ).rejects.not.toMatchObject({ code: "REFUSED" });
    expect(await world("old-smp")).toBe("world of q/smp");
  });
});

describe("the warning at the panel's start, for a folder that is one server's and another's older one", () => {
  async function said(): Promise<string[]> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { reportSharedServerFolders } = await import("@/lib/services/server-folders.service");
    try {
      await reportSharedServerFolders();
      return warn.mock.calls.map((call) => call.join(" "));
    } finally {
      warn.mockRestore();
    }
  }

  it("says that only the folder's name is shared, not a container's", async () => {
    // alpha/beta-r was made before the change: its folder of the older naming
    // is "beta-r", the folder beta/r has now. Their containers are
    // aethera-mc-alpha-beta-r and aethera-mc-beta-r.
    await legacy("alpha", "beta-r");
    await ServerModel.collection.insertOne({
      ...(await ServerModel.collection.findOne({ projectKey: "alpha" }))!,
      _id: new mongoose.Types.ObjectId(),
      projectKey: "beta",
      identifier: "r",
      port: ++port,
      createdAt: new Date(),
    });

    const lines = await said();

    expect(lines).toEqual([
      '[server-folders] The folder "beta-r" of server beta/r is named like the folder of the older naming ' +
        "(the identifier alone) that server alpha/beta-r may have; they share no container name. Nothing was changed.",
    ]);
  });

  it("still says it as before when servers share the folder and container name", async () => {
    await existing("a", "b-c");
    const { folderKey: _key, portKeys: _ports, ...first } = (await ServerModel.collection.findOne({ projectKey: "a" }))!;
    await ServerModel.collection.insertOne({ ...first, _id: new mongoose.Types.ObjectId(), projectKey: "a-b", identifier: "c", port: ++port });

    expect(await said()).toEqual([
      '[server-folders] Servers a/b-c, a-b/c share the folder and container name "a-b-c". Nothing was changed.',
    ]);
  });
});
