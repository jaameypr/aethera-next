import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// "Is this name free?" while a name is typed. The wizard asks for a host of
// the project (the owner and admins, who place servers). A server's settings
// ask for the server: whoever may change its settings gets an answer, for the
// server's own host only, and nothing but free or taken.

const id = () => new mongoose.Types.ObjectId().toString();
const OWNER = id();
const ADMIN = id();
const SETTINGS = id();
const CONSOLE_ONLY = id();
const MEMBER = id();
const STRANGER = id();
const PROJECT_KEY = "named";
const OTHER_PROJECT = "other";
const NODE = id();
const OTHER_NODE = id();
const SERVER_ID = id();
const OTHER_SERVER_ID = id();

const servers = vi.hoisted(() => ({ byId: new Map<string, unknown>() }));
const isRouteNameFree = vi.hoisted(() => vi.fn());
const placementFor = vi.hoisted(() => vi.fn());

vi.mock("@/lib/services/server.service", () => ({
  createServer: vi.fn(),
  startServer: vi.fn(),
  stopServer: vi.fn(),
  recreateServer: vi.fn(),
  deleteServer: vi.fn(),
  updateServer: vi.fn(),
  getServer: vi.fn(async (serverId: string) => servers.byId.get(serverId) ?? null),
  fetchLogs: vi.fn(),
  sendConsoleCommand: vi.fn(),
  isPortAvailable: vi.fn(),
}));
vi.mock("@/lib/services/blueprint.service", () => ({
  listBlueprints: vi.fn(),
  createBlueprint: vi.fn(),
  deleteBlueprint: vi.fn(),
  updateBlueprint: vi.fn(),
  initializeBlueprint: vi.fn(),
  assertMayClaimBlueprint: vi.fn(),
}));
vi.mock("@/lib/routing/server-routing.service", () => ({ isRouteNameFree }));
vi.mock("@/lib/nodes/node.service", () => ({ hostsOpenTo: vi.fn(), placementFor }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
}));

let mongo: MongoMemoryServer;

function serverDoc(serverId: string, projectKey: string, host: string | undefined) {
  return {
    _id: new mongoose.Types.ObjectId(serverId),
    projectKey,
    host,
    route: { name: "survival" },
    access: [
      { userId: new mongoose.Types.ObjectId(SETTINGS), permissions: ["server.settings"] },
      { userId: new mongoose.Types.ObjectId(CONSOLE_ONLY), permissions: ["server.console", "server.start"] },
    ],
  };
}

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  await (await import("@/lib/db/connection")).connectDB();
  const { ProjectModel } = await import("@/lib/db/models/project");
  for (const key of [PROJECT_KEY, OTHER_PROJECT]) {
    await ProjectModel.collection.insertOne({
      name: key,
      key,
      owner: new mongoose.Types.ObjectId(OWNER),
      members: [
        { userId: new mongoose.Types.ObjectId(ADMIN), role: "admin" },
        { userId: new mongoose.Types.ObjectId(MEMBER), role: "manager" },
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

beforeEach(() => {
  servers.byId.clear();
  servers.byId.set(SERVER_ID, serverDoc(SERVER_ID, PROJECT_KEY, NODE));
  servers.byId.set(OTHER_SERVER_ID, serverDoc(OTHER_SERVER_ID, OTHER_PROJECT, OTHER_NODE));
  isRouteNameFree.mockReset().mockResolvedValue(true);
  placementFor.mockReset().mockImplementation(async (_key: string, host: string | null | undefined) => host ?? undefined);
});

async function check(data: { projectKey: string; name: string; host?: string | null; serverId?: string }) {
  const { checkRouteNameAction } = await import("@/app/(app)/actions/servers");
  return checkRouteNameAction(data);
}

describe("checkRouteNameAction for a server's settings", () => {
  it.each([
    ["a user with the server's settings permission", SETTINGS],
    ["the project's owner", OWNER],
  ])("answers %s, for the server's own host, without the name the server has now", async (_who, userId) => {
    currentUser = userId;

    await expect(check({ projectKey: PROJECT_KEY, name: "Lobby", serverId: SERVER_ID })).resolves.toBe(true);
    expect(isRouteNameFree).toHaveBeenCalledWith(NODE, "lobby", SERVER_ID, PROJECT_KEY);

    isRouteNameFree.mockResolvedValue(false);
    await expect(check({ projectKey: PROJECT_KEY, name: "lobby", serverId: SERVER_ID })).resolves.toBe(false);
  });

  it("checks the host of a server on the panel's machine", async () => {
    currentUser = SETTINGS;
    servers.byId.set(SERVER_ID, serverDoc(SERVER_ID, PROJECT_KEY, undefined));

    await check({ projectKey: PROJECT_KEY, name: "lobby", serverId: SERVER_ID });
    expect(isRouteNameFree).toHaveBeenCalledWith(null, "lobby", SERVER_ID, PROJECT_KEY);
  });

  it("never asks another host than the server's, whatever host is sent along", async () => {
    currentUser = SETTINGS;

    await check({ projectKey: PROJECT_KEY, name: "lobby", serverId: SERVER_ID, host: OTHER_NODE });
    expect(isRouteNameFree).toHaveBeenCalledTimes(1);
    expect(isRouteNameFree).toHaveBeenCalledWith(NODE, "lobby", SERVER_ID, PROJECT_KEY);
    expect(placementFor).not.toHaveBeenCalled();
  });

  it.each([
    ["a user with other permissions on the server only", CONSOLE_ONLY],
    ["a project member without an entry on the server", MEMBER],
    ["someone who is not in the project", STRANGER],
  ])("refuses %s, and asks nothing", async (_who, userId) => {
    currentUser = userId;

    await expect(check({ projectKey: PROJECT_KEY, name: "lobby", serverId: SERVER_ID })).rejects.toThrow();
    expect(isRouteNameFree).not.toHaveBeenCalled();
  });

  it("refuses a server of another project than the one named, and one that does not exist, alike", async () => {
    currentUser = SETTINGS;

    const otherProject = await check({ projectKey: PROJECT_KEY, name: "lobby", serverId: OTHER_SERVER_ID }).catch(
      (err: Error) => err.message,
    );
    const missing = await check({ projectKey: PROJECT_KEY, name: "lobby", serverId: id() }).catch(
      (err: Error) => err.message,
    );
    const notAnId = await check({ projectKey: PROJECT_KEY, name: "lobby", serverId: "not-an-id" }).catch(
      (err: Error) => err.message,
    );

    expect(otherProject).toBe("Permission denied");
    expect(missing).toBe("Permission denied");
    expect(notAnId).toBe("Permission denied");
    expect(isRouteNameFree).not.toHaveBeenCalled();
  });

  it("answers false for a name that is not valid, without asking", async () => {
    currentUser = SETTINGS;

    await expect(check({ projectKey: PROJECT_KEY, name: "-bad-", serverId: SERVER_ID })).resolves.toBe(false);
    expect(isRouteNameFree).not.toHaveBeenCalled();
  });
});

describe("checkRouteNameAction for the wizard (a host of the project)", () => {
  it("still answers the owner and admins only", async () => {
    currentUser = ADMIN;
    await expect(check({ projectKey: PROJECT_KEY, name: "lobby", host: NODE })).resolves.toBe(true);
    expect(isRouteNameFree).toHaveBeenCalledWith(NODE, "lobby", undefined, PROJECT_KEY);

    isRouteNameFree.mockClear();
    currentUser = SETTINGS;
    await expect(check({ projectKey: PROJECT_KEY, name: "lobby", host: NODE })).rejects.toThrow();
    expect(isRouteNameFree).not.toHaveBeenCalled();
  });
});
