import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, symlink } from "node:fs/promises";

// The real file service on a real, throwaway data directory: what matters here
// is what ends up in server.properties.

let svc: typeof import("@/lib/services/server-properties.service");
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
  dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-props-"));
  process.env.AETHERA_DATA_DIR = dataDir;

  svc = await import("@/lib/services/server-properties.service");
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

const FILE = [
  "#Minecraft server properties",
  "#Mon Jan 01 00:00:00 UTC 2026",
  "motd=A Minecraft Server",
  "max-players=20",
  "# tuned by hand",
  "view-distance=10",
  "some-mod-setting=on",
  "",
].join("\n");

interface Seed {
  status?: "running" | "stopped" | "starting" | "stopping" | "error";
  /** Content of server.properties; leave out for a server that has no file yet */
  file?: string;
  properties?: Record<string, string>;
}

async function seedServer({ status = "stopped", file, properties }: Seed = {}) {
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
    ...(properties ? { properties } : {}),
    ...(status === "stopped" ? {} : { containerId: "c-1" }),
  });

  const dir = path.join(dataDir, `${PROJECT_KEY}-${identifier}`);
  const filePath = path.join(dir, "server.properties");
  if (file !== undefined) {
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, file, "utf-8");
  }

  return {
    id: String(server._id),
    filePath,
    fileContent: () => readFile(filePath, "utf-8"),
    fileExists: () =>
      stat(filePath).then(
        () => true,
        () => false,
      ),
    stored: async () => (await ServerModel.findById(server._id).lean())!,
  };
}

function values(view: { entries: { key: string; value: string }[] }) {
  return Object.fromEntries(view.entries.map((e) => [e.key, e.value]));
}

// ---------------------------------------------------------------------------

describe("the properties the Configuration tab shows", () => {
  it("are every key of server.properties, in the order of the file", async () => {
    const server = await seedServer({ file: FILE, properties: { motd: "From the wizard" } });

    const view = await svc.readServerProperties(server.id);

    expect(view.source).toBe("file");
    expect(view.entries.map((e) => e.key)).toEqual([
      "motd",
      "max-players",
      "view-distance",
      "some-mod-setting",
    ]);
    // The file wins over what was chosen when the server was created.
    expect(values(view).motd).toBe("A Minecraft Server");
  });

  it("are the values chosen at creation while the server has no file yet", async () => {
    const server = await seedServer({ properties: { motd: "From the wizard", difficulty: "hard" } });

    const view = await svc.readServerProperties(server.id);

    expect(view.source).toBe("seed");
    expect(values(view)).toEqual({ motd: "From the wizard", difficulty: "hard" });
  });

  it("mark the keys the panel sets itself, and never carry the RCON password", async () => {
    const server = await seedServer({
      file: "server-port=25565\nenable-rcon=true\nrcon.port=25575\nrcon.password=hunter2\nmotd=Hi\n",
    });

    const view = await svc.readServerProperties(server.id);
    const byKey = Object.fromEntries(view.entries.map((e) => [e.key, e]));

    expect(byKey["server-port"]).toMatchObject({ value: "25565", locked: true });
    expect(byKey["enable-rcon"].locked).toBe(true);
    expect(byKey["rcon.port"].locked).toBe(true);
    expect(byKey["rcon.password"]).toMatchObject({ value: "", locked: true });
    expect(byKey.motd.locked).toBeUndefined();
    expect(JSON.stringify(view)).not.toContain("hunter2");
  });

  it("show a change that waits for the restart, not the value still in the file", async () => {
    const server = await seedServer({ status: "running", file: FILE });
    await svc.writeServerProperties(server.id, { "max-players": "50", "new-key": "x" });

    const view = await svc.readServerProperties(server.id);
    const byKey = Object.fromEntries(view.entries.map((e) => [e.key, e]));

    expect(view.staged).toBe(true);
    expect(byKey["max-players"]).toMatchObject({ value: "50", staged: true });
    expect(byKey["new-key"]).toMatchObject({ value: "x", staged: true });
    expect(byKey.motd.staged).toBeUndefined();
  });
});

describe("saving properties", () => {
  it("writes into the file of a stopped server and keeps everything else in it", async () => {
    const server = await seedServer({ file: FILE });

    const result = await svc.writeServerProperties(server.id, { "max-players": "50" });

    expect(result.applied).toBe("file");
    expect(await server.fileContent()).toBe(FILE.replace("max-players=20", "max-players=50"));
  });

  it("keeps them for the first start while a stopped server has no file yet", async () => {
    const server = await seedServer({ properties: { motd: "From the wizard", difficulty: "hard" } });

    const result = await svc.writeServerProperties(server.id, { difficulty: "easy" });

    expect(result.applied).toBe("seed");
    expect(await server.fileExists()).toBe(false);
    expect((await server.stored()).properties).toEqual({
      motd: "From the wizard",
      difficulty: "easy",
    });
  });

  it("does not touch the file of a running server: the change waits for the restart", async () => {
    // The game rewrites the file from memory on some commands, which would
    // undo a change written underneath it.
    const server = await seedServer({ status: "running", file: FILE });

    const result = await svc.writeServerProperties(server.id, { "max-players": "50" });

    expect(result.applied).toBe("staged");
    expect(await server.fileContent()).toBe(FILE);
    const stored = await server.stored();
    expect(stored.pendingProperties).toEqual([{ key: "max-players", value: "50" }]);
    expect(stored.configRevision).toBe(1);
  });

  it.each(["starting", "stopping"] as const)(
    "also waits while the server is %s",
    async (status) => {
      const server = await seedServer({ status, file: FILE });

      const result = await svc.writeServerProperties(server.id, { pvp: "false" });

      expect(result.applied).toBe("staged");
      expect(await server.fileContent()).toBe(FILE);
    },
  );

  it("collects changes saved one after the other", async () => {
    const server = await seedServer({ status: "running", file: FILE });

    await svc.writeServerProperties(server.id, { "max-players": "50", pvp: "false" });
    await svc.writeServerProperties(server.id, { "max-players": "60" });

    expect((await server.stored()).pendingProperties).toEqual([
      { key: "max-players", value: "60" },
      { key: "pvp", value: "false" },
    ]);
  });

  it("writes what still waited from the last run together with a save on the stopped server", async () => {
    // Left waiting, the older value would overwrite the newer one at the next start.
    const server = await seedServer({ status: "running", file: FILE });
    await svc.writeServerProperties(server.id, { "max-players": "50", "view-distance": "12" });
    await ServerModel.updateOne({ _id: server.id }, { $set: { status: "stopped" } });

    const result = await svc.writeServerProperties(server.id, { "max-players": "60" });

    expect(result.applied).toBe("file");
    expect(await server.fileContent()).toBe(
      FILE.replace("max-players=20", "max-players=60").replace(
        "view-distance=10",
        "view-distance=12",
      ),
    );
    expect((await server.stored()).pendingProperties ?? []).toEqual([]);
  });

  it("refuses the keys the panel sets itself", async () => {
    const server = await seedServer({ file: FILE });

    await expect(
      svc.writeServerProperties(server.id, { "server-port": "1234", motd: "x" }),
    ).rejects.toThrow(/server-port/);

    expect(await server.fileContent()).toBe(FILE);
  });

  it("refuses a key that is not a property name", async () => {
    const server = await seedServer({ file: FILE });

    await expect(
      svc.writeServerProperties(server.id, { "motd\nserver-port": "1" }),
    ).rejects.toThrow(/not a valid property name/i);

    expect(await server.fileContent()).toBe(FILE);
  });
});

describe("starting a server", () => {
  it("writes the waiting changes into the file and forgets them", async () => {
    const server = await seedServer({ status: "running", file: FILE });
    await svc.writeServerProperties(server.id, { "max-players": "50", "new-key": "x" });

    await svc.applyPropertiesBeforeStart(await server.stored());

    expect(await server.fileContent()).toBe(
      `${FILE.replace("max-players=20", "max-players=50")}new-key=x\n`,
    );
    expect((await server.stored()).pendingProperties ?? []).toEqual([]);
  });

  it("creates the file from the values chosen at creation when there is none", async () => {
    const server = await seedServer({ properties: { motd: "From the wizard", difficulty: "hard" } });

    await svc.applyPropertiesBeforeStart(await server.stored());

    expect(await server.fileContent()).toBe("motd=From the wizard\ndifficulty=hard\n");
  });

  it("never writes the values chosen at creation over a file that exists", async () => {
    const server = await seedServer({ file: FILE, properties: { motd: "From the wizard" } });

    await svc.applyPropertiesBeforeStart(await server.stored());

    expect(await server.fileContent()).toBe(FILE);
  });

  it("creates nothing for a server that has neither", async () => {
    const server = await seedServer();

    await svc.applyPropertiesBeforeStart(await server.stored());

    expect(await server.fileExists()).toBe(false);
  });

  it("does not stop the start when the file cannot be written, and keeps the changes", async () => {
    const server = await seedServer({ status: "running", file: FILE });
    await svc.writeServerProperties(server.id, { "max-players": "50" });
    // Something that is not a file sits where server.properties should be.
    await rm(server.filePath);
    await mkdir(server.filePath);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(svc.applyPropertiesBeforeStart(await server.stored())).resolves.toBeUndefined();

    expect((await server.stored()).pendingProperties).toEqual([
      { key: "max-players", value: "50" },
    ]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("a server.properties that is a link", () => {
  // The server's folder is written by the game and its plugins. A link put
  // there must not make the panel read or write a file elsewhere on the host.
  const SECRET = "JWT_SECRET=do-not-leak\n";

  /** A server whose server.properties points at a file outside its folder. */
  async function linkedServer(seed: Seed = {}) {
    const server = await seedServer(seed);
    const target = path.join(dataDir, `outside-${counter}.env`);
    await writeFile(target, SECRET, "utf-8");
    await mkdir(path.dirname(server.filePath), { recursive: true });
    await symlink(target, server.filePath, "file");
    return { ...server, targetContent: () => readFile(target, "utf-8") };
  }

  it("is not read: what it points to is not shown", async () => {
    const server = await linkedServer();

    await expect(svc.readServerProperties(server.id)).rejects.toThrow(/not a plain file/i);
  });

  it("is not written through by a save", async () => {
    const server = await linkedServer();

    await expect(svc.writeServerProperties(server.id, { motd: "Hi" })).rejects.toThrow(
      /not a plain file/i,
    );
    expect(await server.targetContent()).toBe(SECRET);
  });

  it("is not written through at a start, and the changes keep waiting", async () => {
    const server = await linkedServer({ status: "running" });
    await svc.writeServerProperties(server.id, { motd: "Hi" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(svc.applyPropertiesBeforeStart(await server.stored())).resolves.toBeUndefined();

    expect(await server.targetContent()).toBe(SECRET);
    expect((await server.stored()).pendingProperties).toEqual([{ key: "motd", value: "Hi" }]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not make the first start create a file where it points", async () => {
    const server = await seedServer({ properties: { motd: "From the wizard" } });
    const target = path.join(dataDir, `not-there-${counter}.properties`);
    await mkdir(path.dirname(server.filePath), { recursive: true });
    await symlink(target, server.filePath, "file");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await svc.applyPropertiesBeforeStart(await server.stored());

    expect(
      await stat(target).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    warn.mockRestore();
  });
});
