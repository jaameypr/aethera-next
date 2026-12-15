import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// Who may create a server in a project. The project page offers it to the
// owner and to admins only (everyone else claims a blueprint, which caps RAM
// and CPU), but the API and the server action behind the page did not check:
// any logged-in user could create a server in any project.

const mockCreateServer = vi.fn();
const mockInitializeBlueprint = vi.fn();
vi.mock("@/lib/services/server.service", () => ({
  createServer: (...args: unknown[]) => mockCreateServer(...args),
  listServers: vi.fn(),
  startServer: vi.fn(),
  stopServer: vi.fn(),
  recreateServer: vi.fn(),
  deleteServer: vi.fn(),
  updateServer: vi.fn(),
  getServer: vi.fn(),
  fetchLogs: vi.fn(),
  sendConsoleCommand: vi.fn(),
  isPortAvailable: vi.fn(),
}));
vi.mock("@/lib/services/blueprint.service", () => ({
  listBlueprints: vi.fn(),
  createBlueprint: vi.fn(),
  deleteBlueprint: vi.fn(),
  updateBlueprint: vi.fn(),
  initializeBlueprint: (...args: unknown[]) => mockInitializeBlueprint(...args),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/** Who is logged in. */
let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: { key: string } }) => unknown) =>
    (req: NextRequest, params: { key: string }) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

type RouteContext = { params: Promise<Record<string, string>> };

const id = () => new mongoose.Types.ObjectId().toString();
const OWNER = id();
const ADMIN = id();
const MANAGER = id();
const LEGACY_MEMBER = id();
const VIEWER = id();
const STRANGER = id();
const PROJECT_KEY = "guarded";

const INPUT = {
  name: "Survival",
  identifier: "survival",
  runtime: "minecraft" as const,
  image: "itzg/minecraft-server",
  tag: "stable",
  port: 25565,
  memory: 2048,
};

let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();

  await (await import("@/lib/db/connection")).connectDB();
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "Guarded",
    key: PROJECT_KEY,
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [
      { userId: new mongoose.Types.ObjectId(ADMIN), role: "admin" },
      { userId: new mongoose.Types.ObjectId(MANAGER), role: "manager" },
      { userId: new mongoose.Types.ObjectId(LEGACY_MEMBER), role: "member" },
      { userId: new mongoose.Types.ObjectId(VIEWER), role: "viewer" },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(() => {
  mockCreateServer.mockReset();
  mockCreateServer.mockResolvedValue({ _id: "new-server", ...INPUT });
});

async function postToApi(projectKey = PROJECT_KEY) {
  const route = await import("@/app/api/projects/[key]/servers/route");
  return route.POST(
    new NextRequest(`http://localhost/api/projects/${projectKey}/servers`, {
      method: "POST",
      body: JSON.stringify(INPUT),
    }),
    { key: projectKey } as unknown as RouteContext,
  );
}

async function callAction(projectKey = PROJECT_KEY) {
  const { createServerAction } = await import("@/app/(app)/actions/servers");
  return createServerAction({ projectKey, input: INPUT });
}

const ALLOWED = [
  ["the project's owner", OWNER],
  ["a project admin", ADMIN],
] as const;

const REFUSED = [
  ["a manager, who is to claim a blueprint instead", MANAGER],
  ['a member with the old "member" role', LEGACY_MEMBER],
  ["a viewer", VIEWER],
  ["someone who is not in the project", STRANGER],
] as const;

describe("POST /api/projects/[key]/servers", () => {
  it.each(ALLOWED)("creates a server for %s", async (_who, userId) => {
    currentUser = userId;

    const res = await postToApi();

    expect(res.status).toBe(201);
    expect(mockCreateServer).toHaveBeenCalledWith(PROJECT_KEY, INPUT, userId);
  });

  it.each(REFUSED)("refuses %s", async (_who, userId) => {
    currentUser = userId;

    const res = await postToApi();

    expect(res.status).toBe(403);
    expect(mockCreateServer).not.toHaveBeenCalled();
  });

  it("refuses a project that does not exist, without saying so", async () => {
    currentUser = OWNER;

    const res = await postToApi("no-such-project");

    expect(res.status).toBe(403);
    expect(mockCreateServer).not.toHaveBeenCalled();
  });
});

describe("createServerAction", () => {
  it.each(ALLOWED)("creates a server for %s", async (_who, userId) => {
    currentUser = userId;

    await expect(callAction()).resolves.toEqual({ serverId: "new-server" });
    expect(mockCreateServer).toHaveBeenCalledWith(PROJECT_KEY, INPUT, userId);
  });

  it.each(REFUSED)("refuses %s", async (_who, userId) => {
    currentUser = userId;

    await expect(callAction()).rejects.toThrow();
    expect(mockCreateServer).not.toHaveBeenCalled();
  });

  it.each(["ROUTE_NAME_TAKEN", "ROUTE_NAME_INVALID", "ROUTES_FULL", "ROUTE_CONTAINER_NAME", "ROUTING_OFF", "ROUTING_NEEDS_UPDATE"])(
    "passes the refusal %s on as a code, for the wizard's own words",
    async (code) => {
      currentUser = OWNER;
      const { HttpError } = await import("@/lib/api/errors");
      mockCreateServer.mockRejectedValue(new HttpError(409, "English server text", code));

      await expect(callAction()).resolves.toEqual({ refusal: code });
    },
  );

  it("passes the quota and a held name on with the limit and the time they name (#94), and how many names are held (#116)", async () => {
    currentUser = OWNER;
    const { RouteQuotaError, RouteNameHeldError } = await import("@/lib/api/errors");
    mockCreateServer.mockRejectedValue(new RouteQuotaError(20));
    await expect(callAction()).resolves.toEqual({ refusal: "ROUTE_QUOTA", limit: 20, held: 0, holds: true });
    mockCreateServer.mockRejectedValue(new RouteQuotaError(20, 3));
    await expect(callAction()).resolves.toEqual({ refusal: "ROUTE_QUOTA", limit: 20, held: 3, holds: true });
    mockCreateServer.mockRejectedValue(new RouteQuotaError(20, 0, false, false));
    await expect(callAction()).resolves.toEqual({ refusal: "ROUTE_QUOTA", limit: 20, held: 0, holds: false });
    mockCreateServer.mockRejectedValue(new RouteNameHeldError(new Date("2026-12-15T12:00:00Z")));
    await expect(callAction()).resolves.toEqual({ refusal: "ROUTE_NAME_HELD", until: "2026-12-15T12:00:00.000Z" });
  });

  it("still throws for any other error", async () => {
    currentUser = OWNER;
    mockCreateServer.mockRejectedValue(new Error("Something broke"));

    await expect(callAction()).rejects.toThrow("Something broke");
  });
});

describe("initializeBlueprintAction", () => {
  const claim = async () => {
    const { initializeBlueprintAction } = await import("@/app/(app)/actions/servers");
    return initializeBlueprintAction({ blueprintId: "bp1", projectKey: PROJECT_KEY, input: INPUT });
  };

  beforeEach(() => {
    currentUser = OWNER;
    mockInitializeBlueprint.mockReset();
  });

  it("gives the new server's id", async () => {
    mockInitializeBlueprint.mockResolvedValue({ serverId: "claimed-server" });
    await expect(claim()).resolves.toEqual({ serverId: "claimed-server" });
    expect(mockInitializeBlueprint).toHaveBeenCalledWith("bp1", INPUT, OWNER);
  });

  it.each(["ROUTE_NAME_TAKEN", "ROUTE_NAME_INVALID", "ROUTES_FULL", "ROUTE_CONTAINER_NAME", "ROUTING_OFF", "ROUTING_NEEDS_UPDATE"])(
    "passes the refusal %s on as a code, as the create does, for the wizard's own words",
    async (code) => {
      const { HttpError } = await import("@/lib/api/errors");
      mockInitializeBlueprint.mockRejectedValue(new HttpError(409, "English server text", code));

      await expect(claim()).resolves.toEqual({ refusal: code });
    },
  );

  it("passes the quota and a held name on with the limit and the time they name (#94), and how many names are held (#116)", async () => {
    const { RouteQuotaError, RouteNameHeldError } = await import("@/lib/api/errors");
    mockInitializeBlueprint.mockRejectedValue(new RouteQuotaError(0));
    await expect(claim()).resolves.toEqual({ refusal: "ROUTE_QUOTA", limit: 0, held: 0, holds: true });
    mockInitializeBlueprint.mockRejectedValue(new RouteQuotaError(5, 2));
    await expect(claim()).resolves.toEqual({ refusal: "ROUTE_QUOTA", limit: 5, held: 2, holds: true });
    mockInitializeBlueprint.mockRejectedValue(new RouteNameHeldError(new Date("2026-12-15T12:00:00Z")));
    await expect(claim()).resolves.toEqual({ refusal: "ROUTE_NAME_HELD", until: "2026-12-15T12:00:00.000Z" });
  });

  it("still throws for any other error", async () => {
    mockInitializeBlueprint.mockRejectedValue(new Error("Blueprint already claimed"));
    await expect(claim()).rejects.toThrow("Blueprint already claimed");
  });
});
