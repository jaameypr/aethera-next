import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { landing } from "../helpers/landing";

// createServer asks the host whether its port is free. That is Docker, and
// without Docker a real listen on the port: nothing a test of access may
// depend on (a slow or missing socket, or any program on 25570, fails it).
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

let mongo: MongoMemoryServer;
let dataDir: string;
let serverAccess: typeof import("@/lib/services/server-access");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;

const OWNER_ID = new mongoose.Types.ObjectId().toString();
const MANAGER_ID = new mongoose.Types.ObjectId().toString();
const VIEWER_ID = new mongoose.Types.ObjectId().toString();
const OUTSIDER_ID = new mongoose.Types.ObjectId().toString();
const PROJECT_KEY = "perm-test";

beforeAll(async () => {
  await mongoose.disconnect();
  (global as any).mongooseConnection = { conn: null, promise: null };

  dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-access-"));
  process.env.AETHERA_DATA_DIR = dataDir;
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  await (await import("@/lib/db/connection")).connectDB();

  serverAccess = await import("@/lib/services/server-access");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;

  await ProjectModel.create({
    name: "Perm Test",
    key: PROJECT_KEY,
    owner: OWNER_ID,
    members: [
      { userId: MANAGER_ID, role: "manager" },
      { userId: VIEWER_ID, role: "viewer" },
    ],
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(dataDir, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

beforeEach(async () => {
  await ServerModel.deleteMany({});
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function createServer(access: { userId: string; permissions: string[] }[] = []) {
  return ServerModel.create({
    name: "Test Server",
    projectKey: PROJECT_KEY,
    identifier: `srv-${Date.now()}`,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status: "stopped",
    env: {},
    properties: {},
    startOnBoot: false,
    access,
  });
}

// ---------------------------------------------------------------------------
// assertServerPermission
// ---------------------------------------------------------------------------

describe("assertServerPermission", () => {
  it("allows the project owner regardless of access entries", async () => {
    const server = await createServer([]); // owner has no explicit entry
    await expect(
      serverAccess.assertServerPermission(server.toObject(), OWNER_ID, "server.start"),
    ).resolves.toBeUndefined();
  });

  it("allows a manager who has the required permission in server.access", async () => {
    const server = await createServer([
      { userId: MANAGER_ID, permissions: ["server.start", "server.stop", "server.console"] },
    ]);
    await expect(
      serverAccess.assertServerPermission(server.toObject(), MANAGER_ID, "server.start"),
    ).resolves.toBeUndefined();
  });

  it("denies a viewer who has no server.access entry", async () => {
    const server = await createServer([]); // viewer was never granted access
    await expect(
      serverAccess.assertServerPermission(server.toObject(), VIEWER_ID, "server.start"),
    ).rejects.toThrow(/Permission denied/i);
  });

  it("denies a viewer with an empty permissions array in server.access", async () => {
    const server = await createServer([{ userId: VIEWER_ID, permissions: [] }]);
    await expect(
      serverAccess.assertServerPermission(server.toObject(), VIEWER_ID, "server.console"),
    ).rejects.toThrow(/Permission denied/i);
  });

  it("denies a manager who lacks the specific permission (e.g. server.settings)", async () => {
    const server = await createServer([
      { userId: MANAGER_ID, permissions: ["server.start", "server.stop"] },
    ]);
    await expect(
      serverAccess.assertServerPermission(server.toObject(), MANAGER_ID, "server.settings"),
    ).rejects.toThrow(/Permission denied/i);
  });

  it("denies a user who is not a project member at all", async () => {
    const server = await createServer([]);
    await expect(
      serverAccess.assertServerPermission(server.toObject(), OUTSIDER_ID, "server.start"),
    ).rejects.toThrow(/Permission denied/i);
  });

  it("respects per-server revocation: removed entry means denied even if still a project member", async () => {
    // Manager's entry was removed (per-server revoke)
    const server = await createServer([]); // no entry for MANAGER_ID
    await expect(
      serverAccess.assertServerPermission(server.toObject(), MANAGER_ID, "server.start"),
    ).rejects.toThrow(/Permission denied/i);
  });
});

// ---------------------------------------------------------------------------
// createServer backfills member access
// ---------------------------------------------------------------------------

describe("createServer member backfill", () => {
  it("populates server.access for existing project members based on their role", async () => {
    const { createServer: svcCreate } = await import("@/lib/services/server.service");

    // Mock logAction and grantIfAbsent dependencies
    const server = await svcCreate(
      PROJECT_KEY,
      {
        name: "Backfill Test",
        identifier: `backfill-${Date.now()}`,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 25570,
        memory: 1024,
      },
      OWNER_ID,
    );

    const doc = await ServerModel.findById(server._id).lean();
    const accessUserIds = (doc!.access ?? []).map((a: any) => a.userId.toString());

    // Manager should have an entry (non-empty permissions)
    expect(accessUserIds).toContain(MANAGER_ID);

    // Viewer should NOT have an entry (empty permissions are skipped)
    expect(accessUserIds).not.toContain(VIEWER_ID);

    const managerEntry = (doc!.access ?? []).find((a: any) => a.userId.toString() === MANAGER_ID);
    expect(managerEntry!.permissions).toContain("server.start");
    expect(managerEntry!.permissions).toContain("server.stop");
    expect(managerEntry!.permissions).toContain("server.console");
  });
});

// The record is there for a while before the members get their access: a
// change of them meanwhile is made on the new server too, or waits.
describe("the members of a project that changes while a server is made in it", () => {
  const BUSY_KEY = "perm-busy";
  const NEW_ID = new mongoose.Types.ObjectId().toString();
  const ALL = ["server.start", "server.stop", "server.console", "server.files", "server.backups", "server.settings"];
  let projects: typeof import("@/lib/services/project.service");

  beforeAll(async () => {
    projects = await import("@/lib/services/project.service");
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await ProjectModel.deleteMany({ key: BUSY_KEY });
    await ProjectModel.create({
      name: "Busy",
      key: BUSY_KEY,
      owner: OWNER_ID,
      members: [{ userId: MANAGER_ID, role: "admin" }],
    });
  });

  let made = 0;
  async function create() {
    const { createServer: svcCreate } = await import("@/lib/services/server.service");
    const server = await svcCreate(
      BUSY_KEY,
      {
        name: "Busy",
        identifier: `busy-${++made}`,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 25580 + made,
        memory: 1024,
      },
      OWNER_ID,
    );
    return async (userId: string) =>
      ((await ServerModel.findById(server._id).lean())!.access ?? [])
        .filter((a) => String(a.userId) === userId)
        .map((a) => [...a.permissions].sort());
  }

  /** Holds the write that gives the members their access. */
  function heldAtTheGift(hold: () => Promise<void>) {
    for (const method of ["findByIdAndUpdate", "updateOne"] as const) {
      const target = ServerModel as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = target[method].bind(ServerModel);
      vi.spyOn(target, method).mockImplementation((...args: unknown[]) => {
        const gives = !!(args[1] as { $push?: { access?: { $each?: unknown } } })?.$push?.access?.$each;
        const query = original(...args) as { exec: (...a: unknown[]) => Promise<unknown> };
        if (!gives) return query;
        const exec = query.exec.bind(query);
        query.exec = async (...a: unknown[]) => {
          await hold();
          return exec(...a);
        };
        return query;
      });
    }
  }

  it.each([
    ["removed", () => projects.removeMember(BUSY_KEY, MANAGER_ID), []],
    ["made a viewer", () => projects.updateMemberRole(BUSY_KEY, MANAGER_ID, "viewer"), []],
    [
      "made a manager",
      () => projects.updateMemberRole(BUSY_KEY, MANAGER_ID, "manager"),
      [ALL.filter((p) => p !== "server.settings").sort()],
    ],
  ])("keeps no old rights on it for one who is %s meanwhile", async (_what, change, after) => {
    const { hold, landed } = landing(`members:${BUSY_KEY}`, change);
    heldAtTheGift(hold);
    const entriesOf = await create();
    await landed();
    expect(await entriesOf(MANAGER_ID)).toEqual(after);
  });

  it("gives one who is added meanwhile one entry, which a later change finds", async () => {
    const { UserModel } = await import("@/lib/db/models/user");
    const { hold, landed } = landing(`members:${BUSY_KEY}`, () => projects.addMember(BUSY_KEY, NEW_ID, "admin"));
    // The creator's own grants: after the record is made, before the members are read.
    const original = UserModel.findById.bind(UserModel) as (...args: unknown[]) => { exec: () => Promise<unknown> };
    vi.spyOn(UserModel, "findById").mockImplementation(((...args: unknown[]) => {
      const query = original(...args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        await hold();
        return exec();
      };
      return query;
    }) as never);
    const entriesOf = await create();
    await landed();
    expect(await entriesOf(NEW_ID)).toEqual([[...ALL].sort()]);

    await projects.updateMemberRole(BUSY_KEY, NEW_ID, "manager");
    expect((await entriesOf(NEW_ID)).flat()).not.toContain("server.settings");
  });
});

// ---------------------------------------------------------------------------
// serversOpenTo: what canAccessServer lets a user open, as lists
// ---------------------------------------------------------------------------

describe("serversOpenTo", () => {
  const OTHER_KEY = "perm-other";
  const STRANGER_ID = new mongoose.Types.ObjectId().toString();

  async function serverIn(projectKey: string, identifier: string, access: { userId: string; permissions: string[] }[] = []) {
    const made = await ServerModel.create({
      name: identifier,
      projectKey,
      identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 25565,
      memory: 2048,
      status: "stopped",
      env: {},
      properties: {},
      startOnBoot: false,
      access,
    });
    return made.toObject();
  }

  beforeAll(async () => {
    await ProjectModel.create({ name: "Other", key: OTHER_KEY, owner: STRANGER_ID, members: [] });
  });

  it("lists the servers canAccessServer opens to each user, by project or by a grant of its own", async () => {
    const servers = [
      await serverIn(PROJECT_KEY, "own-a"),
      await serverIn(PROJECT_KEY, "own-b", [{ userId: MANAGER_ID, permissions: ["server.start"] }]),
      await serverIn(OTHER_KEY, "other-granted", [{ userId: OUTSIDER_ID, permissions: [] }]),
      await serverIn(OTHER_KEY, "other-closed"),
    ];
    for (const userId of [OWNER_ID, MANAGER_ID, VIEWER_ID, OUTSIDER_ID, STRANGER_ID]) {
      const open = await serverAccess.serversOpenTo(userId);
      for (const server of servers) {
        const linked = open.projects.includes(server.projectKey) || open.servers.includes(String(server._id));
        expect({ userId, server: server.identifier, linked }).toEqual({
          userId,
          server: server.identifier,
          linked: await serverAccess.canAccessServer(server, userId),
        });
      }
    }
    expect(await serverAccess.serversOpenTo(OUTSIDER_ID)).toEqual({ projects: [], servers: [String(servers[2]._id)] });
    expect((await serverAccess.serversOpenTo(VIEWER_ID)).projects).toEqual([PROJECT_KEY]);
  });
});
