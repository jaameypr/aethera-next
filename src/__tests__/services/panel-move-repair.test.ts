import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The first start of a panel restored on a new machine: the containers of the
// old machine are not here. Their ids are forgotten (servers of this machine),
// and every module's container is made again from its stored settings, from
// the image that came in the bundle. Once.

const reinstallModule = vi.fn();
const stopModule = vi.fn();
vi.mock("@/lib/services/module-manager.service", () => ({
  reinstallModule: (...a: unknown[]) => reinstallModule(...a),
  stopModule: (...a: unknown[]) => stopModule(...a),
  checkModuleHealth: vi.fn(async () => ({ healthy: true, status: "running" })),
}));

let mongo: MongoMemoryServer;
let service: typeof import("@/lib/services/panel-move.service");
let Move: typeof import("@/lib/db/models/panel-move").PanelMoveModel;
let Server: typeof import("@/lib/db/models/server").ServerModel;
let Module: typeof import("@/lib/db/models/installed-module").InstalledModuleModel;
const admin = new mongoose.Types.ObjectId();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  service = await import("@/lib/services/panel-move.service");
  Move = (await import("@/lib/db/models/panel-move")).PanelMoveModel;
  Server = (await import("@/lib/db/models/server")).ServerModel;
  Module = (await import("@/lib/db/models/installed-module")).InstalledModuleModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  reinstallModule.mockReset();
  stopModule.mockReset();
  await Move.deleteMany({});
  await Server.deleteMany({});
  await Module.deleteMany({});
});

const server = (identifier: string, extra: Record<string, unknown>) =>
  Server.create({
    name: identifier,
    projectKey: "alpha",
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "latest",
    port: 25565,
    memory: 1024,
    ...extra,
  });

const mod = (moduleId: string, type: "docker" | "code" = "docker") =>
  Module.create({
    moduleId,
    name: moduleId,
    version: "1.0.0",
    type,
    status: "running",
    manifest: { id: moduleId },
    config: [],
    sidebar: [],
    permissions: [],
    installedBy: admin,
    containerId: "old-container",
  });

async function restoreRecord() {
  await Move.create({
    key: "panel",
    maintenance: { since: new Date(), reason: "restored", by: null },
    restore: {
      at: new Date(),
      bundleId: "b1",
      bundleCreatedAt: new Date(),
      panelVersion: "1.2.0",
      fromGeneration: 1,
      generation: 2,
      includeLocalServers: true,
      localHostOff: false,
      counts: {},
      pieces: [],
      images: ["stats"],
      repairs: null,
    },
  });
}

describe("the first start after a restore", () => {
  it("does nothing on a panel that was not restored", async () => {
    await server("survival", { containerId: "abc", status: "running" });
    await service.repairAfterRestore();
    expect((await Server.findOne().lean())?.containerId).toBe("abc");
    expect(reinstallModule).not.toHaveBeenCalled();
  });

  it("forgets the containers of this machine's servers, and makes every module's container again", async () => {
    await restoreRecord();
    await server("survival", { containerId: "abc", containerStatus: "running", status: "running" });
    await server("creative", { containerId: "def", status: "running", host: "65f0000000000000000000a1" });
    await mod("stats");
    await mod("discord");
    await mod("pages", "code");
    reinstallModule.mockImplementation(async (id: string, options: { reuseLocalImage?: boolean; onImage?: (how: string) => void }) => {
      expect(options.reuseLocalImage).toBe(true);
      if (id === "discord") throw new Error("pull failed");
      options.onImage?.("image");
      return {};
    });

    await service.repairAfterRestore();

    const local = await Server.findOne({ identifier: "survival" }).lean();
    expect(local?.containerId).toBeUndefined();
    expect(local?.containerStatus).toBeUndefined();
    expect(local?.status).toBe("stopped");
    // A node's server is its node's: untouched.
    expect((await Server.findOne({ identifier: "creative" }).lean())?.containerId).toBe("def");
    expect(reinstallModule.mock.calls.map((c) => c[0]).sort()).toEqual(["discord", "stats"]);

    const repairs = (await Move.findOne().lean())?.restore?.repairs;
    expect(repairs).toMatchObject({ containerIdsCleared: 1 });
    expect(repairs?.at).toBeTruthy();
    expect(repairs?.modules).toEqual(
      expect.arrayContaining([
        { moduleId: "stats", result: "image", message: null },
        { moduleId: "discord", result: "failed", message: "pull failed" },
      ]),
    );

    // Once.
    reinstallModule.mockClear();
    await service.repairAfterRestore();
    expect(reinstallModule).not.toHaveBeenCalled();
  });

  it("keeps a module that was stopped on purpose stopped", async () => {
    await restoreRecord();
    await mod("stats");
    await Module.create({
      moduleId: "wiki",
      name: "wiki",
      version: "1.0.0",
      type: "docker",
      status: "stopped",
      manifest: { id: "wiki" },
      config: [],
      sidebar: [],
      permissions: [],
      installedBy: admin,
      containerId: "old-container",
    });
    const order: string[] = [];
    reinstallModule.mockImplementation(async (id: string, options: { onImage?: (how: string) => void }) => {
      order.push(`remade ${id}`);
      await Module.updateOne({ moduleId: id }, { status: "running" });
      options.onImage?.("image");
      return {};
    });
    stopModule.mockImplementation(async (id: string) => {
      order.push(`stopped ${id}`);
      await Module.updateOne({ moduleId: id }, { status: "stopped" });
      return {};
    });

    await service.repairAfterRestore();

    expect(order).toEqual(["remade stats", "remade wiki", "stopped wiki"]);
    expect((await Module.findOne({ moduleId: "wiki" }).lean())?.status).toBe("stopped");
    expect((await Module.findOne({ moduleId: "stats" }).lean())?.status).toBe("running");
    expect((await Move.findOne().lean())?.restore?.repairs?.modules).toEqual([
      { moduleId: "stats", result: "image", message: null },
      { moduleId: "wiki", result: "image", message: null },
    ]);
  });
});
