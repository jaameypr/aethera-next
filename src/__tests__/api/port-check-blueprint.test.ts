import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The create page's port check answers who may create a server in the
// project, and on a blueprint's page who may claim that blueprint. It is the
// quick check either way: it starts nothing on the host.

vi.mock("@pruefertit/docker-orchestrator", () => ({
  listContainers: vi.fn(async () => []),
  checkPortAvailable: vi.fn(async () => true),
  createClient: vi.fn(),
  createOrchestrator: vi.fn(),
  definePreset: vi.fn(),
}));
vi.mock("@/lib/docker/orchestrator", () => ({
  getOrchestrator: vi.fn(),
  getDockerClient: vi.fn(async () => ({})),
  CONTAINER_PREFIX_MC: "aethera-mc-",
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
}));

const OWNER = new mongoose.Types.ObjectId().toString();
const MANAGER = new mongoose.Types.ObjectId().toString();
const VIEWER = new mongoose.Types.ObjectId().toString();
let mongo: MongoMemoryServer;
let blueprintId: string;
let otherBlueprintId: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  const { ProjectModel } = await import("@/lib/db/models/project");
  for (const key of ["proj", "other"]) {
    await ProjectModel.collection.insertOne({
      name: key,
      key,
      owner: new mongoose.Types.ObjectId(OWNER),
      members: [
        { userId: new mongoose.Types.ObjectId(MANAGER), role: "manager" },
        { userId: new mongoose.Types.ObjectId(VIEWER), role: "viewer" },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  const { BlueprintModel } = await import("@/lib/db/models/blueprint");
  const blueprint = await BlueprintModel.create({ projectKey: "proj", name: "B", maxRam: 2048, createdBy: OWNER });
  blueprintId = String(blueprint._id);
  const other = await BlueprintModel.create({ projectKey: "other", name: "O", maxRam: 2048, createdBy: OWNER });
  otherBlueprintId = String(other._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

async function check(user: string, data: { projectKey: string; port: number; blueprintId?: string }) {
  currentUser = user;
  const { checkPortAction } = await import("@/app/(app)/actions/servers");
  return checkPortAction(data);
}

describe("the port check on a blueprint's page", () => {
  it("answers a member who may claim the blueprint", async () => {
    expect(await check(MANAGER, { projectKey: "proj", port: 25565, blueprintId })).toEqual({ free: true });
  });

  it("does not answer that member without the blueprint", async () => {
    await expect(check(MANAGER, { projectKey: "proj", port: 25565 })).rejects.toThrow();
  });

  it("does not answer a viewer, nor for a blueprint of another project", async () => {
    await expect(check(VIEWER, { projectKey: "proj", port: 25565, blueprintId })).rejects.toThrow();
    await expect(
      check(MANAGER, { projectKey: "proj", port: 25565, blueprintId: otherBlueprintId }),
    ).rejects.toThrow();
  });
});
