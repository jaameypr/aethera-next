import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";

// A server created from a backup gets the backup's server.properties before
// its first start. The values chosen in the wizard still win over the file's,
// and the file's other keys stay. A restore into a server that has started
// before restores the file as it was.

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
vi.mock("@/lib/services/project.service", () => ({ logAction: vi.fn() }));

let mongo: MongoMemoryServer;
let root: string;
const ACTOR = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-props-backup-"));
  process.env.AETHERA_DATA_DIR = root;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

const RESTORED = ["#from the backup", "motd=Old name", "max-players=20", "level-seed=12345", ""].join("\n");

async function createdFromBackup(identifier: string) {
  const { createServer } = await import("@/lib/services/server.service");
  const server = await createServer(
    "proj",
    {
      name: "From backup",
      identifier,
      runtime: "minecraft",
      image: "itzg/minecraft-server",
      tag: "stable",
      port: 26000 + identifier.length,
      memory: 1024,
      properties: { motd: "Chosen in the wizard", "max-players": "5" },
    } as never,
    ACTOR,
  );
  // What the restore of the backup's config puts there before the first start.
  const file = path.join(root, `proj-${identifier}`, "server.properties");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, RESTORED);
  return { id: String(server._id), file };
}

async function startPreparation(id: string) {
  const { ServerModel } = await import("@/lib/db/models/server");
  const { applyPropertiesBeforeStart } = await import("@/lib/services/server-properties.service");
  await applyPropertiesBeforeStart((await ServerModel.findById(id).lean())! as never);
}

describe("a server created from a backup", () => {
  it("starts with the wizard's values over the backup's file, and the file's other keys", async () => {
    const { id, file } = await createdFromBackup("first");

    await startPreparation(id);

    const text = await readFile(file, "utf-8");
    expect(text).toContain("motd=Chosen in the wizard");
    expect(text).toContain("max-players=5");
    expect(text).toContain("level-seed=12345");
    expect(text).not.toContain("motd=Old name");
  });

  it("is restored as the backup was, once it has started", async () => {
    const { id, file } = await createdFromBackup("second");
    await startPreparation(id);

    // A restore later on.
    await writeFile(file, RESTORED);
    await startPreparation(id);

    expect(await readFile(file, "utf-8")).toBe(RESTORED);
  });
});
