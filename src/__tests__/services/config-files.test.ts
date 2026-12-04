import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, symlink } from "node:fs/promises";

// The real thing on a throwaway data directory: what is found in a server's
// folder, and what ends up in its files.

let svc: typeof import("@/lib/services/config-files.service");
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
  dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-configs-"));
  process.env.AETHERA_DATA_DIR = dataDir;

  svc = await import("@/lib/services/config-files.service");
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
    /** Where `name` is in the server's folder. */
    at: (name: string) => path.join(dir, ...name.split("/")),
    content: (file: string) => readFile(path.join(dir, file), "utf-8"),
    exists: (file: string) =>
      stat(path.join(dir, file)).then(
        () => true,
        () => false,
      ),
    stored: async () => (await ServerModel.findById(server._id).lean())!,
  };
}

/** The groups as "kind name: path, path". */
function outline(groups: Awaited<ReturnType<typeof svc.listConfigFiles>>) {
  return groups.map(
    (g) => `${g.kind} ${g.name}: ${g.files.map((f) => f.path).join(", ")}`.replace("  ", " "),
  );
}

describe("the configuration files of a server", () => {
  it("are the server's own, the mods' and the plugins', grouped by what they belong to", async () => {
    const server = await seedServer({
      // the server software
      "bukkit.yml": "a: 1",
      "spigot.yml": "a: 1",
      // mods
      "config/jei-client.toml": "a = 1",
      "config/jei-server.toml": "a = 1",
      "config/voicechat/voicechat-server.properties": "port=24454",
      "world/serverconfig/forge-server.toml": "a = 1",
      // plugins
      "plugins/Essentials/config.yml": "a: 1",
      "plugins/Essentials/kits/starter.yml": "a: 1",
      // not configuration
      "server.properties": "motd=Hi",
      "ops.json": "[]",
      "eula.txt": "eula=true",
      "mods/jei.jar": "binary",
      "plugins/Essentials.jar": "binary",
      "config/jei/cache.bin": "binary",
      "world/level.dat": "binary",
      "logs/latest.log": "log",
    });

    const groups = await svc.listConfigFiles(server.id);

    expect(outline(groups)).toEqual([
      "server : bukkit.yml, spigot.yml",
      "plugin Essentials: plugins/Essentials/config.yml, plugins/Essentials/kits/starter.yml",
      "mod forge: world/serverconfig/forge-server.toml",
      "mod jei: config/jei-client.toml, config/jei-server.toml",
      "mod voicechat: config/voicechat/voicechat-server.properties",
    ]);
    expect(groups[0].files[0]).toEqual({ path: "bukkit.yml", size: 4 });
  });

  it("puts a mod's folder and its loose files together", async () => {
    const server = await seedServer({
      "config/create-common.toml": "a = 1",
      "config/create/ponder.json": "{}",
    });

    expect(outline(await svc.listConfigFiles(server.id))).toEqual([
      "mod create: config/create-common.toml, config/create/ponder.json",
    ]);
  });

  it("follows the world's name for the per-world mod settings", async () => {
    const server = await seedServer({
      "server.properties": "level-name=survival\n",
      "survival/serverconfig/forge-server.toml": "a = 1",
      "world/serverconfig/old-server.toml": "a = 1",
    });

    expect(outline(await svc.listConfigFiles(server.id))).toEqual([
      "mod forge: survival/serverconfig/forge-server.toml",
    ]);
  });

  it("are none for a server that has not run yet", async () => {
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
    });

    expect(await svc.listConfigFiles(String(server._id))).toEqual([]);
  });

  it("leave out a file too large to edit in a text field", async () => {
    const server = await seedServer({
      "config/small.toml": "a = 1",
      "config/huge.json": "x".repeat(600 * 1024),
    });

    expect(outline(await svc.listConfigFiles(server.id))).toEqual(["mod small: config/small.toml"]);
  });

  it("stop at a number of files per plugin that can still be looked through", async () => {
    const files: Record<string, string> = { "plugins/Essentials/config.yml": "a: 1" };
    for (let i = 0; i < 80; i++) {
      files[`plugins/Essentials/userdata/player-${String(i).padStart(2, "0")}.yml`] = "a: 1";
    }
    const server = await seedServer(files);

    const [group] = await svc.listConfigFiles(server.id);

    expect(group.files).toHaveLength(40);
    expect(group.truncated).toBe(true);
    // The plugin's own files come before those in its folders.
    expect(group.files[0].path).toBe("plugins/Essentials/config.yml");
  });
});

describe("opening a configuration file", () => {
  it("gives its text", async () => {
    const server = await seedServer({ "config/jei-client.toml": "# comment\na = 1\n" });

    expect(await svc.readConfigFile(server.id, "config/jei-client.toml")).toEqual({
      content: "# comment\na = 1\n",
    });
  });

  it.each([
    "ops.json",
    "server.properties",
    "mods/jei.jar",
    "world/level.dat",
    "config/../ops.json",
    "../other-server/config/a.toml",
    "/etc/passwd",
    "config\\..\\ops.json",
    "config/.secret.yml",
    "",
  ])("refuses %j, which is not one", async (file) => {
    const server = await seedServer({ "ops.json": "[]", "config/a.toml": "a = 1" });

    await expect(svc.readConfigFile(server.id, file)).rejects.toThrow(/not a configuration file/i);
  });

  it("says so when the file is gone", async () => {
    const server = await seedServer({ "config/a.toml": "a = 1" });

    await expect(svc.readConfigFile(server.id, "config/b.toml")).rejects.toThrow(/not found/i);
  });
});

describe("saving a configuration file", () => {
  it("writes the text as it is given", async () => {
    const server = await seedServer({ "config/jei-client.toml": "a = 1\n" });

    const result = await svc.writeConfigFile(server.id, "config/jei-client.toml", "# mine\na = 2\n");

    expect(await server.content("config/jei-client.toml")).toBe("# mine\na = 2\n");
    expect(result.restartNeeded).toBe(false);
    expect((await server.stored()).configRevision ?? 0).toBe(0);
  });

  it("says that a restart is needed when the server is running", async () => {
    // Most mods and plugins read their files once, when they start.
    const server = await seedServer({ "plugins/Essentials/config.yml": "a: 1\n" }, "running");

    const result = await svc.writeConfigFile(server.id, "plugins/Essentials/config.yml", "a: 2\n");

    expect(await server.content("plugins/Essentials/config.yml")).toBe("a: 2\n");
    expect(result.restartNeeded).toBe(true);
    expect((await server.stored()).configRevision).toBe(1);
  });

  it("does not create files", async () => {
    const server = await seedServer({ "config/a.toml": "a = 1" });

    await expect(svc.writeConfigFile(server.id, "config/new.toml", "a = 1")).rejects.toThrow(
      /not found/i,
    );
    expect(await server.exists("config/new.toml")).toBe(false);
  });

  it("refuses a file that is not a configuration file", async () => {
    const server = await seedServer({ "ops.json": "[]" });

    await expect(svc.writeConfigFile(server.id, "ops.json", "[1]")).rejects.toThrow(
      /not a configuration file/i,
    );
    expect(await server.content("ops.json")).toBe("[]");
  });

  it("refuses more text than a configuration file holds", async () => {
    const server = await seedServer({ "config/a.toml": "a = 1" });

    await expect(
      svc.writeConfigFile(server.id, "config/a.toml", "x".repeat(2 * 1024 * 1024)),
    ).rejects.toThrow(/too large/i);
    expect(await server.content("config/a.toml")).toBe("a = 1");
  });
});

describe("links in a server's folder", () => {
  // Mods and plugins write that folder. A link in it must not lead the panel
  // to a file somewhere else on the host.
  const SECRET = "password = hunter2\n";

  /** A folder that is not part of any server, with files worth protecting. */
  async function outside(files: Record<string, string>) {
    const dir = await mkdtemp(path.join(dataDir, "outside-"));
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content, "utf-8");
    }
    return { dir, content: (file: string) => readFile(path.join(dir, file), "utf-8") };
  }

  const paths = (groups: Awaited<ReturnType<typeof svc.listConfigFiles>>) =>
    groups.flatMap((group) => group.files.map((file) => file.path));

  it("a folder that is a link is not looked into", async () => {
    const server = await seedServer({ "bukkit.yml": "a: 1" });
    const elsewhere = await outside({ "secret.toml": SECRET, "Evil/config.yml": SECRET });
    await symlink(elsewhere.dir, server.at("config"), "dir");
    await symlink(elsewhere.dir, server.at("plugins"), "dir");

    expect(paths(await svc.listConfigFiles(server.id))).toEqual(["bukkit.yml"]);
  });

  it("a file behind a folder that is a link cannot be read", async () => {
    const server = await seedServer({ "plugins/Essentials/config.yml": "a: 1" });
    const elsewhere = await outside({ "config.yml": SECRET });
    await symlink(elsewhere.dir, server.at("plugins/Evil"), "dir");

    await expect(svc.readConfigFile(server.id, "plugins/Evil/config.yml")).rejects.toThrow(
      /not found/i,
    );
  });

  it("a file behind a folder that is a link cannot be written", async () => {
    const server = await seedServer({ "bukkit.yml": "a: 1" });
    const elsewhere = await outside({ "secret.toml": SECRET });
    await symlink(elsewhere.dir, server.at("config"), "dir");

    await expect(svc.writeConfigFile(server.id, "config/secret.toml", "mine = 1")).rejects.toThrow(
      /not found/i,
    );
    expect(await elsewhere.content("secret.toml")).toBe(SECRET);
  });

  it("a file that is a link itself can be neither read nor written", async () => {
    const server = await seedServer({ "config/a.toml": "a = 1" });
    const elsewhere = await outside({ "secret.toml": SECRET });
    await symlink(path.join(elsewhere.dir, "secret.toml"), server.at("config/link.toml"), "file");

    await expect(svc.readConfigFile(server.id, "config/link.toml")).rejects.toThrow(/not found/i);
    await expect(svc.writeConfigFile(server.id, "config/link.toml", "mine = 1")).rejects.toThrow(
      /not found/i,
    );
    expect(await elsewhere.content("secret.toml")).toBe(SECRET);
    expect(paths(await svc.listConfigFiles(server.id))).toEqual(["config/a.toml"]);
  });

  it("the world is not looked for where a linked server.properties says it is", async () => {
    const server = await seedServer({ "elsewhere/serverconfig/forge-server.toml": "a = 1" });
    const outsideFile = await outside({ "any.properties": "level-name=elsewhere\n" });
    await symlink(
      path.join(outsideFile.dir, "any.properties"),
      server.at("server.properties"),
      "file",
    );

    expect(paths(await svc.listConfigFiles(server.id))).toEqual([]);
  });
});
