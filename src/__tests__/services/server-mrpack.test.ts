import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";

// A modpack file uploaded in the wizard waits on the panel's machine under the
// id of its upload. Creating the server hands it over: it ends up in the new
// server's folder as pack.mrpack, and the waiting copy is gone.

// Docker is not part of this: every port is free.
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

// The copy into the server's folder fails when asked to: a full disk.
const copy = vi.hoisted(() => ({
  fails: false,
  /** While set, the copy waits for it, after it says it has begun (`begun`). */
  hold: null as Promise<void> | null,
  begun: () => {},
}));
vi.mock("@/lib/hosts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/hosts")>();
  return {
    ...actual,
    hostFor: (server: Parameters<typeof actual.hostFor>[0]) => {
      const host = actual.hostFor(server);
      if (copy.hold) {
        const held = copy.hold;
        return {
          ...host,
          files: {
            ...host.files,
            uploadStream: async (...args: Parameters<typeof host.files.uploadStream>) => {
              copy.begun();
              await held;
              return host.files.uploadStream(...args);
            },
          },
        };
      }
      if (!copy.fails) return host;
      return {
        ...host,
        files: {
          ...host.files,
          uploadStream: async () => {
            throw new Error("ENOSPC: no space left on device");
          },
        },
      };
    },
  };
});

let svc: typeof import("@/lib/services/server.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;

let mongo: MongoMemoryServer;
let root: string;
let dataDir: string;
let counter = 0;

const PROJECT_KEY = "proj";
const ACTOR = new mongoose.Types.ObjectId().toString();
const UPLOAD_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-mrpack-"));
  dataDir = path.join(root, "run");
  await mkdir(dataDir, { recursive: true });
  process.env.AETHERA_DATA_DIR = dataDir;

  svc = await import("@/lib/services/server.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

beforeEach(async () => {
  copy.fails = false;
  copy.hold = null;
  await ServerModel.deleteMany({});
  await rm(path.join(dataDir, ".mrpack-uploads"), { recursive: true, force: true });
  vi.restoreAllMocks();
});

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

/** The waiting copy is taken away after the hand-over; give that a moment. */
async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function create(mrpackUploadId: string) {
  const identifier = `pack-${++counter}`;
  return svc
    .createServer(
      PROJECT_KEY,
      {
        name: "Packed",
        identifier,
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 25000 + counter,
        memory: 2048,
        packSource: "modrinth",
        packReference: { mrpackUploadId },
      } as Parameters<typeof svc.createServer>[1],
      ACTOR,
    )
    .then((server) => ({ server, dir: path.join(dataDir, `${PROJECT_KEY}-${identifier}`) }));
}

describe("the modpack file of a new server", () => {
  it("is in the server's folder as pack.mrpack, and waits no longer", async () => {
    // Kept for the user who uploaded it, who creates the server.
    const waiting = path.join(dataDir, ".mrpack-uploads", `pack-${ACTOR}-${UPLOAD_ID}.mrpack`);
    await mkdir(path.dirname(waiting), { recursive: true });
    await writeFile(waiting, "the pack");

    const { dir } = await create(UPLOAD_ID);
    await settled();

    expect(await readFile(path.join(dir, "pack.mrpack"), "utf-8")).toBe("the pack");
    expect(await exists(waiting)).toBe(false);
  });

  it("is not taken from another user's upload", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const someoneElse = new mongoose.Types.ObjectId().toString();
    const theirs = path.join(dataDir, ".mrpack-uploads", `pack-${someoneElse}-${UPLOAD_ID}.mrpack`);
    await mkdir(path.dirname(theirs), { recursive: true });
    await writeFile(theirs, "their pack");

    const { dir } = await create(UPLOAD_ID);
    await settled();

    expect(await exists(path.join(dir, "pack.mrpack"))).toBe(false);
    expect(await readFile(theirs, "utf-8")).toBe("their pack");
  });

  it("waits no longer when it could not be copied, and the server is created all the same", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const waiting = path.join(dataDir, ".mrpack-uploads", `pack-${ACTOR}-${UPLOAD_ID}.mrpack`);
    await mkdir(path.dirname(waiting), { recursive: true });
    await writeFile(waiting, "the pack");
    copy.fails = true;

    const { server, dir } = await create(UPLOAD_ID);
    await settled();

    expect(await ServerModel.countDocuments({ _id: server._id })).toBe(1);
    expect(await exists(path.join(dir, "pack.mrpack"))).toBe(false);
    expect(await exists(waiting)).toBe(false);
    // It is given back: no server is being made with it, and a discard finds it gone, not in use.
    const packs = await import("@/lib/services/pack-uploads.service");
    expect(packs.takenPacks()).toBe(0);
    await expect(packs.discardKeptPack(ACTOR, UPLOAD_ID)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("is not let go of for a new upload of its user while the server is made with it, nor discarded", async () => {
    const packs = await import("@/lib/services/pack-uploads.service");
    const waiting = path.join(dataDir, ".mrpack-uploads", `pack-${ACTOR}-${UPLOAD_ID}.mrpack`);
    await mkdir(path.dirname(waiting), { recursive: true });
    await writeFile(waiting, "the pack");
    // Two more uploads of the user's are open: the kept pack takes the third place.
    const upload = (n: number) => `0f8fad5b-d9cb-469f-a165-00000000000${n}`;
    for (const n of [1, 2]) await packs.acceptPackPiece(ACTOR, upload(n), 0, 10, new Uint8Array(1));
    let go!: () => void;
    copy.hold = new Promise<void>((resolve) => (go = resolve));
    const begun = new Promise<void>((resolve) => (copy.begun = resolve));

    const creating = create(UPLOAD_ID);
    await begun;
    // A fourth upload finds the places taken: the pack the server is made with is not the one to go.
    await expect(packs.acceptPackPiece(ACTOR, upload(3), 0, 10, new Uint8Array(1))).rejects.toMatchObject({
      name: "TooManyUploadsError",
    });
    await expect(packs.discardKeptPack(ACTOR, UPLOAD_ID)).rejects.toMatchObject({ statusCode: 409 });
    expect(await exists(waiting)).toBe(true);

    go();
    const { dir } = await creating;
    await settled();
    expect(await readFile(path.join(dir, "pack.mrpack"), "utf-8")).toBe("the pack");
    expect(await exists(waiting)).toBe(false);
    expect(packs.takenPacks()).toBe(0);
    // Its place is free again.
    expect(await packs.acceptPackPiece(ACTOR, upload(3), 0, 10, new Uint8Array(1))).toBe(1);
  });

  it("does not stop the server from being created when it is gone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { server, dir } = await create("11111111-2222-3333-4444-555555555555");

    expect(await ServerModel.countDocuments({ _id: server._id })).toBe(1);
    expect(await exists(dir)).toBe(true);
    expect(await exists(path.join(dir, "pack.mrpack"))).toBe(false);
  });

  it.each(["x/../../victim", "x\\..\\..\\victim", "../victim"])(
    "is nothing but an upload: the id %j takes no other file",
    async (id) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      // Where each of these ids would lead if it were put into a path as it is.
      await mkdir(path.join(dataDir, ".mrpack-uploads", "pack-.."), { recursive: true });
      const victims = [
        path.join(dataDir, "victim.mrpack"),
        path.join(dataDir, ".mrpack-uploads", "pack-..", "victim.mrpack"),
      ];
      for (const victim of victims) await writeFile(victim, "not an upload");

      const { server, dir } = await create(id);
      await settled();

      expect(await ServerModel.countDocuments({ _id: server._id })).toBe(1);
      expect(await exists(path.join(dir, "pack.mrpack"))).toBe(false);
      for (const victim of victims) {
        expect(await readFile(victim, "utf-8")).toBe("not an upload");
      }
    },
  );
});
