import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";

// The file manager on a throwaway data directory: what it shows of a server's
// folder and what its operations leave on disk.

let svc: typeof import("@/lib/services/file.service");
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
  dataDir = await mkdtemp(path.join(os.tmpdir(), "aethera-files-"));
  process.env.AETHERA_DATA_DIR = dataDir;

  svc = await import("@/lib/services/file.service");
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

async function seedServer(files: Record<string, string>, opts: { legacyDir?: boolean } = {}) {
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
    status: "stopped",
  });
  if (opts.legacyDir) {
    // A server with a folder of the older naming was made before folders
    // were scoped to projects.
    await ServerModel.collection.updateOne(
      { _id: server._id },
      { $set: { createdAt: new Date("2026-03-01T00:00:00Z") } },
    );
  }

  const dir = path.join(dataDir, opts.legacyDir ? identifier : `${PROJECT_KEY}-${identifier}`);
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

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe("the file tree of a server", () => {
  it("lists folders first, then files, each sorted by name, with paths relative to the server folder", async () => {
    const server = await seedServer({
      "server.properties": "motd=Hi",
      "banned-ips.json": "[]",
      "world/level.dat": "x",
      "config/a.yml": "a: 1",
    });

    const tree = await svc.getFileTree(server.id);

    expect(tree.map((n) => [n.name, n.isDirectory])).toEqual([
      ["config", true],
      ["world", true],
      ["banned-ips.json", false],
      ["server.properties", false],
    ]);
    const config = tree[0];
    expect(config.children).toHaveLength(1);
    expect(config.children![0]).toMatchObject({
      name: "a.yml",
      path: path.join("config", "a.yml"),
      isDirectory: false,
      size: 4,
    });
    expect(config.children![0].modifiedAt).toBeInstanceOf(Date);
  });

  it("hides entries whose name starts with a dot", async () => {
    const server = await seedServer({ ".rcon-cli.env": "secret", "mods/.disabled/x.jar": "x", "a.txt": "a" });

    const tree = await svc.getFileTree(server.id);

    expect(tree.map((n) => n.name)).toEqual(["mods", "a.txt"]);
    expect(tree[0].children).toEqual([]);
  });

  it("stops six folders down", async () => {
    const server = await seedServer({ "1/2/3/4/5/6/7/deep.txt": "x" });

    let node = (await svc.getFileTree(server.id))[0];
    const names = [node.name];
    while (node.children?.length) {
      node = node.children[0];
      names.push(node.name);
    }

    expect(names).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(node.children).toEqual([]);
  });

  it("is empty for a server whose folder does not exist yet", async () => {
    const server = await seedServer({});
    await rm(server.dir, { recursive: true, force: true });

    expect(await svc.getFileTree(server.id)).toEqual([]);
  });

  it("finds a folder that still has its name from before projects were part of it", async () => {
    const server = await seedServer({ "old.txt": "old" }, { legacyDir: true });

    expect((await svc.getFileTree(server.id)).map((n) => n.name)).toEqual(["old.txt"]);
    expect((await svc.readFile(server.id, "old.txt")).content).toBe("old");
  });

  it("refuses a server that does not exist", async () => {
    await expect(svc.getFileTree(new mongoose.Types.ObjectId().toString())).rejects.toThrow(
      "Server not found",
    );
  });
});

describe("reading and writing a server's files", () => {
  it("reads a file with its size", async () => {
    const server = await seedServer({ "config/a.yml": "a: 1" });

    expect(await svc.readFile(server.id, "config/a.yml")).toEqual({ content: "a: 1", size: 4 });
  });

  it("does not read a folder", async () => {
    const server = await seedServer({ "config/a.yml": "a: 1" });

    await expect(svc.readFile(server.id, "config")).rejects.toThrow("Cannot read a directory");
  });

  it("writes a file and creates the folders above it", async () => {
    const server = await seedServer({});

    await svc.writeFile(server.id, "plugins/Essentials/config.yml", "x: 1");

    expect(await server.content("plugins/Essentials/config.yml")).toBe("x: 1");
  });

  it("overwrites a file that exists", async () => {
    const server = await seedServer({ "a.txt": "old" });

    await svc.writeFile(server.id, "a.txt", "new");

    expect(await server.content("a.txt")).toBe("new");
  });

  it("stores an upload byte for byte", async () => {
    const server = await seedServer({});
    const bytes = new Uint8Array([0, 255, 10, 13, 80, 75]);

    await svc.uploadFile(server.id, "mods/new/mod.jar", new File([bytes], "ignored.jar"));

    expect(new Uint8Array(await readFile(path.join(server.dir, "mods/new/mod.jar")))).toEqual(bytes);
  });

  it("deletes a file, and a folder with everything in it", async () => {
    const server = await seedServer({ "a.txt": "a", "world/region/r.0.0.mca": "x" });

    await svc.deleteFile(server.id, "a.txt");
    await svc.deleteFile(server.id, "world");

    expect(await server.exists("a.txt")).toBe(false);
    expect(await server.exists("world")).toBe(false);
  });

  it("deleting what is not there is not an error", async () => {
    const server = await seedServer({});

    await expect(svc.deleteFile(server.id, "nothing.txt")).resolves.toBeUndefined();
  });

  // Refused by the panel itself, with a code the Files tab says in its
  // user's words, before any host is asked: a node's runner of before would
  // remove the whole folder.
  it.each([".", "", "world/..", "./", "world/../."])(
    "never deletes the server's folder itself, named %j",
    async (itself) => {
      const server = await seedServer({ "a.txt": "a", "world/level.dat": "w" });

      const refused = await svc.deleteFile(server.id, itself).then(
        () => null,
        (err: unknown) => err as { statusCode?: unknown; code?: unknown; message?: unknown },
      );
      expect(refused?.statusCode).toBe(400);
      expect(refused?.code).toBe("SERVER_FOLDER_ITSELF");
      expect(String(refused?.message)).toMatch(/server's folder itself cannot be removed/);

      expect(await server.content("a.txt")).toBe("a");
      expect(await server.content("world/level.dat")).toBe("w");
    },
  );
});

describe("a remove through a folder above the server's own", () => {
  // Decided by the panel as the host decides it, before any host is asked:
  // a node's runner of before (protocol 2 to 4) resolves "../<folder>" to
  // the server's folder itself and removes it whole. The URL's encoded
  // forms are as Next hands them over, decoded.
  const forms = (folder: string) => [
    `../${folder}`,
    `a/../../${folder}`,
    `world/../../${folder}/`,
    `./../${folder}`,
    `..\\${folder}`,
    decodeURIComponent(`..%2F${folder}`),
    decodeURIComponent(`..%5C${folder}`),
    decodeURIComponent(`a%2F..%2F..%2F${folder}`),
    "a/../a.txt",
    "/a.txt",
    "../..",
  ];

  it("is refused for every form, and no host is asked", async () => {
    const server = await seedServer({ "a.txt": "a", "world/level.dat": "w" });
    const { getLocalHost } = await import("@/lib/hosts");
    const removing = vi.spyOn(getLocalHost().files, "remove");
    try {
      for (const filepath of forms(path.basename(server.dir))) {
        const refused = await svc.deleteFile(server.id, filepath).then(
          () => null,
          (err: unknown) => err as { statusCode?: unknown; code?: unknown },
        );
        expect(refused, filepath).toMatchObject({ statusCode: 400, code: "OUTSIDE_SERVER_DIR" });
      }
      expect(removing).not.toHaveBeenCalled();
    } finally {
      removing.mockRestore();
    }
    expect(await server.content("a.txt")).toBe("a");
    expect(await server.content("world/level.dat")).toBe("w");
  });
});

describe("moving a server's files", () => {
  it("moves a file into a folder that does not exist yet", async () => {
    const server = await seedServer({ "a.txt": "a" });

    await svc.moveFile(server.id, "a.txt", "archive/2026/a.txt");

    expect(await server.exists("a.txt")).toBe(false);
    expect(await server.content("archive/2026/a.txt")).toBe("a");
  });

  it("does not move a folder into itself", async () => {
    const server = await seedServer({ "world/level.dat": "x" });

    await expect(svc.moveFile(server.id, "world", "world/copy")).rejects.toThrow(
      "Cannot move a path into itself or one of its subdirectories",
    );
    await expect(svc.moveFile(server.id, "world", "world")).rejects.toThrow(
      "Cannot move a path into itself or one of its subdirectories",
    );
  });
});

describe("downloading from a server", () => {
  it("streams a file with its name and size", async () => {
    const server = await seedServer({ "logs/latest.log": "line one\nline two\n" });

    const download = await svc.downloadFile(server.id, "logs/latest.log");

    expect(download.filename).toBe("latest.log");
    expect(download.size).toBe(18);
    expect((await readAll(download.stream)).toString("utf-8")).toBe("line one\nline two\n");
  });

  it("does not stream a folder as a file", async () => {
    const server = await seedServer({ "logs/latest.log": "x" });

    await expect(svc.downloadFile(server.id, "logs")).rejects.toThrow("Path is a directory");
  });

  it("streams a folder as a zip named after it", async () => {
    const server = await seedServer({ "world/level.dat": "level", "world/data/a.dat": "a" });

    const download = await svc.downloadFolderAsZip(server.id, "world");
    const zip = await readAll(download.stream);

    expect(download.filename).toBe("world.zip");
    expect(zip.subarray(0, 2).toString("latin1")).toBe("PK");
    // Entry names are stored uncompressed in a zip.
    expect(zip.includes(Buffer.from("level.dat"))).toBe(true);
    expect(zip.includes(Buffer.from("data/a.dat"))).toBe(true);
  });

  it("does not zip a file", async () => {
    const server = await seedServer({ "a.txt": "a" });

    await expect(svc.downloadFolderAsZip(server.id, "a.txt")).rejects.toThrow("Path is not a directory");
  });
});

describe("a path that leaves the server's folder", () => {
  const OUTSIDE = "Access denied: path is outside the server directory";

  it("is refused by every operation", async () => {
    const server = await seedServer({ "a.txt": "a" });
    const other = await seedServer({ "secret.txt": "secret" });
    const escape = `../${path.basename(other.dir)}/secret.txt`;

    await expect(svc.readFile(server.id, escape)).rejects.toThrow(OUTSIDE);
    await expect(svc.writeFile(server.id, escape, "x")).rejects.toThrow(OUTSIDE);
    await expect(svc.deleteFile(server.id, escape)).rejects.toThrow(OUTSIDE);
    await expect(svc.uploadFile(server.id, escape, new File(["x"], "x"))).rejects.toThrow(OUTSIDE);
    await expect(svc.moveFile(server.id, "a.txt", escape)).rejects.toThrow(OUTSIDE);
    await expect(svc.moveFile(server.id, escape, "b.txt")).rejects.toThrow(OUTSIDE);
    await expect(svc.downloadFile(server.id, escape)).rejects.toThrow(OUTSIDE);
    await expect(svc.downloadFolderAsZip(server.id, "..")).rejects.toThrow(OUTSIDE);

    expect(await other.content("secret.txt")).toBe("secret");
  });

  it("is refused when it is absolute", async () => {
    const server = await seedServer({});
    const other = await seedServer({ "secret.txt": "secret" });

    await expect(svc.readFile(server.id, path.join(other.dir, "secret.txt"))).rejects.toThrow(OUTSIDE);
  });

  it("is refused for a folder whose name only starts like the server's", async () => {
    const server = await seedServer({});
    const sibling = `${server.dir}-old`;
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "secret.txt"), "secret");

    await expect(
      svc.readFile(server.id, `../${path.basename(sibling)}/secret.txt`),
    ).rejects.toThrow(OUTSIDE);
  });
});
