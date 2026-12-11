import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";

// Mods, plugins and datapacks on a throwaway data directory.

let svc: typeof import("@/lib/services/addon.service");
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;

let mongo: MongoMemoryServer;
let dataDir: string;
let counter = 0;

const PROJECT_KEY = "proj";

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-addons-"));
  process.env.AETHERA_DATA_DIR = dataDir;

  svc = await import("@/lib/services/addon.service");
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  await (await import("@/lib/db/connection")).connectDB();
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

async function seedServer(
  files: Record<string, string>,
  status: "running" | "stopped" = "stopped",
) {
  const identifier = `mc-${++counter}`;
  const server = await ServerModel.create({
    name: "MC",
    projectKey: PROJECT_KEY,
    identifier,
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 2048,
    status,
    ...(status === "running" ? { containerId: "c-1" } : {}),
  });

  const dir = path.join(dataDir, `${PROJECT_KEY}-${identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }

  return {
    id: String(server._id),
    dir,
    content: (file: string) => readFile(path.join(dir, file), "utf-8"),
    exists: (file: string) =>
      stat(path.join(dir, file)).then(
        () => true,
        () => false,
      ),
  };
}

const STOPPED_ONLY = "Server must be stopped for this operation";

describe("the mods of a server", () => {
  it("lists active and switched-off mods together, sorted by name", async () => {
    const server = await seedServer({
      "mods/zeta.jar": "zz",
      "mods/alpha.jar": "a",
      "mods/.disabled/beta.jar": "bbb",
      "mods/.index/skip.json": "{}",
    });

    const mods = await svc.listMods(server.id);

    expect(mods.map((m) => [m.name, m.filename, m.size, m.enabled])).toEqual([
      ["alpha", "alpha.jar", 1, true],
      ["beta", "beta.jar", 3, false],
      ["zeta", "zeta.jar", 2, true],
    ]);
    expect(mods[0].modifiedAt).toBeInstanceOf(Date);
  });

  it("lists a folder among the mods with size 0", async () => {
    const server = await seedServer({ "mods/library/inner.jar": "xxxx" });

    expect(await svc.listMods(server.id)).toMatchObject([
      { name: "library", filename: "library", size: 0, enabled: true },
    ]);
  });

  it("is an empty list when the server has no mods folder", async () => {
    const server = await seedServer({});

    expect(await svc.listMods(server.id)).toEqual([]);
  });

  it("can be listed while the server runs", async () => {
    const server = await seedServer({ "mods/a.jar": "a" }, "running");

    expect(await svc.listMods(server.id)).toHaveLength(1);
  });

  it("stores an upload in the mods folder and describes it", async () => {
    const server = await seedServer({});

    const entry = await svc.uploadMod(server.id, new File(["jar-bytes"], "sodium-0.6.jar"));

    expect(entry).toMatchObject({
      name: "sodium-0.6",
      filename: "sodium-0.6.jar",
      size: 9,
      enabled: true,
    });
    expect(await server.content("mods/sodium-0.6.jar")).toBe("jar-bytes");
  });

  it("switches a mod off by moving it aside, and on again by moving it back", async () => {
    const server = await seedServer({ "mods/a.jar": "a" });

    await svc.excludeMod(server.id, "a.jar");
    expect(await server.exists("mods/a.jar")).toBe(false);
    expect(await server.content("mods/.disabled/a.jar")).toBe("a");

    await svc.includeMod(server.id, "a.jar");
    expect(await server.content("mods/a.jar")).toBe("a");
    expect(await server.exists("mods/.disabled/a.jar")).toBe(false);
  });

  it("deletes a mod wherever it is, active or switched off", async () => {
    const server = await seedServer({ "mods/a.jar": "a", "mods/.disabled/b.jar": "b" });

    await svc.deleteMod(server.id, "a.jar");
    await svc.deleteMod(server.id, "b.jar");

    expect(await server.exists("mods/a.jar")).toBe(false);
    expect(await server.exists("mods/.disabled/b.jar")).toBe(false);
  });

  it("changes nothing while the server is not stopped", async () => {
    const server = await seedServer({ "mods/a.jar": "a" }, "running");

    await expect(svc.uploadMod(server.id, new File(["x"], "b.jar"))).rejects.toThrow(STOPPED_ONLY);
    await expect(svc.deleteMod(server.id, "a.jar")).rejects.toThrow(STOPPED_ONLY);
    await expect(svc.excludeMod(server.id, "a.jar")).rejects.toThrow(STOPPED_ONLY);
    await expect(svc.includeMod(server.id, "a.jar")).rejects.toThrow(STOPPED_ONLY);

    expect(await server.content("mods/a.jar")).toBe("a");
    expect(await server.exists("mods/b.jar")).toBe(false);
  });

  it("refuses a server that does not exist", async () => {
    await expect(svc.listMods(new mongoose.Types.ObjectId().toString())).rejects.toThrow(
      "Server not found",
    );
  });
});

describe("an add-on larger than the panel takes", () => {
  it("is refused before it is read, and nothing is stored", async () => {
    const { ADDON_MAX_BYTES } = await import("@/host/limits");
    const s = await seedServer({});
    let read = false;
    const big = {
      name: "big.jar",
      size: ADDON_MAX_BYTES + 1,
      arrayBuffer: async () => {
        read = true;
        return new ArrayBuffer(0);
      },
    } as unknown as File;
    await expect(svc.uploadMod(s.id, big)).rejects.toMatchObject({ statusCode: 413 });
    expect(read).toBe(false);
    expect(await s.exists("mods/big.jar")).toBe(false);
  });
});

describe("the plugins of a server", () => {
  it("are listed from, uploaded to and deleted from the plugins folder", async () => {
    const server = await seedServer({ "plugins/Essentials.jar": "e" });

    await svc.uploadPlugin(server.id, new File(["v"], "Vault.jar"));
    expect((await svc.listPlugins(server.id)).map((p) => p.filename)).toEqual([
      "Essentials.jar",
      "Vault.jar",
    ]);

    await svc.deletePlugin(server.id, "Essentials.jar");
    expect(await server.exists("plugins/Essentials.jar")).toBe(false);
    expect(await server.content("plugins/Vault.jar")).toBe("v");
  });
});

describe("the datapacks of a server", () => {
  it("live in the world's datapacks folder", async () => {
    const server = await seedServer({ "world/datapacks/vanilla-tweaks.zip": "zip" });

    await svc.uploadDatapack(server.id, new File(["p"], "terralith.zip"));

    expect((await svc.listDatapacks(server.id)).map((d) => [d.name, d.enabled])).toEqual([
      ["terralith", true],
      ["vanilla-tweaks", true],
    ]);
    expect(await server.content("world/datapacks/terralith.zip")).toBe("p");
  });

  it("are switched off and on like mods, and deleted", async () => {
    const server = await seedServer({ "world/datapacks/a.zip": "a" });

    await svc.deactivateDatapack(server.id, "a.zip");
    expect(await server.content("world/datapacks/.disabled/a.zip")).toBe("a");
    expect((await svc.listDatapacks(server.id))[0].enabled).toBe(false);

    await svc.activateDatapack(server.id, "a.zip");
    expect(await server.content("world/datapacks/a.zip")).toBe("a");

    await svc.deleteDatapack(server.id, "a.zip");
    expect(await server.exists("world/datapacks/a.zip")).toBe(false);
  });
});

describe("an add-on name that is not a plain file name", () => {
  const REFUSED = "must be a plain file name";

  it("cannot delete outside the add-on folder", async () => {
    const server = await seedServer({ "mods/a.jar": "a", "server.properties": "motd=Hi" });
    const other = await seedServer({ "world/level.dat": "level" });
    const escape = `../../${path.basename(other.dir)}/world`;

    await expect(svc.deleteMod(server.id, "../server.properties")).rejects.toThrow(REFUSED);
    await expect(svc.deleteMod(server.id, escape)).rejects.toThrow(REFUSED);
    await expect(svc.deletePlugin(server.id, "..")).rejects.toThrow(REFUSED);
    await expect(svc.deleteDatapack(server.id, "../../world")).rejects.toThrow(REFUSED);

    expect(await server.content("server.properties")).toBe("motd=Hi");
    expect(await other.content("world/level.dat")).toBe("level");
    expect(await server.content("mods/a.jar")).toBe("a");
  });

  it("cannot be uploaded to outside the add-on folder", async () => {
    const server = await seedServer({ "server.properties": "motd=Hi" });

    await expect(
      svc.uploadMod(server.id, new File(["evil"], "../server.properties")),
    ).rejects.toThrow(REFUSED);
    await expect(
      svc.uploadPlugin(server.id, new File(["evil"], "../../escaped.jar")),
    ).rejects.toThrow(REFUSED);

    expect(await server.content("server.properties")).toBe("motd=Hi");
    expect(await exists(path.join(dataDir, "escaped.jar"))).toBe(false);
  });

  it("cannot move a file of the server in or out of the add-on folder", async () => {
    const server = await seedServer({ "mods/a.jar": "a", "server.properties": "motd=Hi" });

    await expect(svc.excludeMod(server.id, "../server.properties")).rejects.toThrow(REFUSED);
    await expect(svc.includeMod(server.id, "../../server.properties")).rejects.toThrow(REFUSED);
    await expect(svc.deactivateDatapack(server.id, "../level.dat")).rejects.toThrow(REFUSED);

    expect(await server.content("server.properties")).toBe("motd=Hi");
    expect(await server.exists("mods/.disabled/server.properties")).toBe(false);
  });
});

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

describe("the PROXY mod routing keeps", () => {
  const route = { name: "play", proxy: "fabric", modVersion: "abc", modFile: "proxy-protocol-support-1.1.0.jar" };

  async function routed() {
    const server = await seedServer({
      "mods/proxy-protocol-support-1.1.0.jar": "kept",
      "mods/other.jar": "other",
    });
    await ServerModel.updateOne({ _id: server.id }, { $set: { route } });
    return server;
  }

  it("is marked in the list, another mod is not", async () => {
    const server = await routed();

    const mods = await svc.listMods(server.id);

    expect(mods.find((m) => m.filename === route.modFile)?.keptByRouting).toBe(true);
    expect(mods.find((m) => m.filename === "other.jar")?.keptByRouting).toBeUndefined();
  });

  it("is refused to be deleted or excluded (409)", async () => {
    const server = await routed();

    await expect(svc.deleteMod(server.id, route.modFile)).rejects.toMatchObject({
      statusCode: 409,
      code: "KEPT_BY_ROUTING",
    });
    await expect(svc.excludeMod(server.id, route.modFile)).rejects.toMatchObject({ statusCode: 409 });
    expect(await server.exists(`mods/${route.modFile}`)).toBe(true);
  });

  it("lets another mod be deleted", async () => {
    const server = await routed();

    await svc.deleteMod(server.id, "other.jar");

    expect(await server.exists("mods/other.jar")).toBe(false);
  });

  it("marks nothing when routing set up no mod", async () => {
    const server = await seedServer({ "mods/proxy-protocol-support-1.1.0.jar": "x" });
    await ServerModel.updateOne({ _id: server.id }, { $set: { route: { name: "play", proxy: "paper", modFile: route.modFile } } });

    const mods = await svc.listMods(server.id);

    expect(mods[0].keptByRouting).toBeUndefined();
    await svc.deleteMod(server.id, route.modFile);
  });
});
