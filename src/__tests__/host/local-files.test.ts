import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createLocalHost } from "@/host/local";
import type { Host, ServerRef } from "@/host/types";

// The local host's files, text files and add-ons on a throwaway data
// directory: what a call may name, and what it must never reach.

let root: string;
let host: Host;
let counter = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-host-files-"));
  const dirOf = (projectKey: string, identifier: string) =>
    path.join(root, "run", `${projectKey}-${identifier}`);

  host = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => path.join(root, "run"),
      getBackupDir: () => path.join(root, "backup"),
      getUploadDir: () => path.join(root, "upload"),
      getServerDataPath: dirOf,
      resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
      ensureServerDir: async () => {},
      deleteServerDir: async () => {},
      getServerDirSize: async () => 0,
    },
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seed(files: Record<string, string>) {
  const server: ServerRef = {
    id: "65f000000000000000000001",
    projectKey: "proj",
    identifier: `mc-${++counter}`,
  };
  const dir = path.join(root, "run", `proj-${server.identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }
  return {
    server,
    dir,
    content: (file: string) => readFile(path.join(dir, file), "utf-8"),
    exists: (file: string) => exists(path.join(dir, file)),
  };
}

function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function codeOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "nothing thrown";
}

const OUTSIDE = "Access denied: path is outside the server directory";

describe("a file of a server", () => {
  it("is named by a path relative to the server's folder", async () => {
    const s = await seed({ "config/a.yml": "a: 1" });

    expect(await host.files.read(s.server, "config/a.yml")).toEqual({ content: "a: 1", size: 4 });

    await host.files.write(s.server, "config/deep/b.yml", "b: 2");
    expect(await s.content("config/deep/b.yml")).toBe("b: 2");

    await host.files.upload(s.server, "c.bin", new Uint8Array([104, 105]));
    expect(await s.content("c.bin")).toBe("hi");
  });

  it("is never named by an absolute path, not even one inside the folder", async () => {
    const s = await seed({ "a.yml": "a: 1" });
    const absolute = path.join(s.dir, "a.yml");

    await expect(host.files.read(s.server, absolute)).rejects.toThrow(OUTSIDE);
    await expect(host.files.write(s.server, absolute, "x")).rejects.toThrow(OUTSIDE);
    await expect(host.files.remove(s.server, absolute)).rejects.toThrow(OUTSIDE);
    await expect(host.files.move(s.server, "a.yml", absolute)).rejects.toThrow(OUTSIDE);
    await expect(host.files.download(s.server, absolute)).rejects.toThrow(OUTSIDE);
    await expect(host.files.downloadZip(s.server, s.dir)).rejects.toThrow(OUTSIDE);

    expect(await s.content("a.yml")).toBe("a: 1");
  });

  it("cannot be reached in another server's folder", async () => {
    const s = await seed({ "a.yml": "a: 1" });
    const other = await seed({ "secret.yml": "s: 1" });
    const escape = `../proj-${other.server.identifier}/secret.yml`;

    expect(await codeOf(host.files.read(s.server, escape))).toBe("OUTSIDE_SERVER_DIR");
    expect(await codeOf(host.files.write(s.server, escape, "x"))).toBe("OUTSIDE_SERVER_DIR");
    expect(await codeOf(host.files.remove(s.server, escape))).toBe("OUTSIDE_SERVER_DIR");
    expect(await codeOf(host.files.upload(s.server, escape, new Uint8Array(1)))).toBe(
      "OUTSIDE_SERVER_DIR",
    );
    expect(await codeOf(host.files.move(s.server, escape, "mine.yml"))).toBe("OUTSIDE_SERVER_DIR");
    expect(await codeOf(host.files.move(s.server, "a.yml", escape))).toBe("OUTSIDE_SERVER_DIR");

    expect(await other.content("secret.yml")).toBe("s: 1");
    expect(await s.exists("mine.yml")).toBe(false);
  });

  it.each([
    ["the folder itself", "."],
    ["no path", ""],
    ["a path back up to the folder", "config/.."],
    ["the folder itself, said with a slash", "./"],
  ])("is never the server's folder itself: a remove of %s is refused, and nothing goes", async (_what, itself) => {
    const s = await seed({ "a.yml": "a: 1", "world/level.dat": "w" });

    const refused = await host.files.remove(s.server, itself).then(
      () => null,
      (err: unknown) => err as { code?: unknown; reason?: unknown; message?: unknown },
    );
    expect(refused?.code).toBe("REFUSED");
    expect(refused?.reason).toBe("SERVER_FOLDER_ITSELF");
    expect(String(refused?.message)).toMatch(/server's folder itself cannot be removed/);

    expect(await s.content("a.yml")).toBe("a: 1");
    expect(await s.content("world/level.dat")).toBe("w");
  });

  it("cannot be reached in a folder whose name only starts like the server's", async () => {
    const s = await seed({ "a.yml": "a: 1" });
    const sibling = `${s.dir}-old`;
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "secret.yml"), "s: 1");

    const escape = `../${path.basename(sibling)}/secret.yml`;
    expect(await codeOf(host.files.read(s.server, escape))).toBe("OUTSIDE_SERVER_DIR");
  });

  it("is refused for a server reference that is not made of plain names", async () => {
    const s = await seed({ "a.yml": "a: 1" });

    for (const server of [
      { ...s.server, projectKey: ".." },
      { ...s.server, identifier: `../proj-${s.server.identifier}` },
      { ...s.server, identifier: "" },
    ]) {
      expect(await codeOf(host.files.tree(server))).toBe("INVALID_SERVER_REF");
      expect(await codeOf(host.files.read(server, "a.yml"))).toBe("INVALID_SERVER_REF");
      expect(await codeOf(host.textFiles.read(server, "a.yml"))).toBe("INVALID_SERVER_REF");
      expect(await codeOf(host.addons.list(server, "mods"))).toBe("INVALID_SERVER_REF");
    }
  });

  it("is listed as plain data, with times as numbers", async () => {
    const s = await seed({ "b.txt": "bb", "world/level.dat": "x" });

    const tree = await host.files.tree(s.server);

    expect(JSON.parse(JSON.stringify(tree))).toEqual(tree);
    expect(tree.map((node) => node.name)).toEqual(["world", "b.txt"]);
    expect(typeof tree[1].modifiedAt).toBe("number");
    expect(tree[0].children?.[0].path).toBe(path.join("world", "level.dat"));
  });
});

describe("a text file of a server", () => {
  it("is read and written as text", async () => {
    const s = await seed({ "server.properties": "motd=Hi", "config/a.toml": "a = 1" });

    expect(await host.textFiles.read(s.server, "server.properties")).toEqual({
      status: "ok",
      content: "motd=Hi",
    });
    expect(await host.textFiles.write(s.server, "config/a.toml", "a = 2")).toEqual({
      status: "ok",
    });
    expect(await s.content("config/a.toml")).toBe("a = 2");
  });

  it("is reported missing instead of being created by a write", async () => {
    const s = await seed({});

    expect(await host.textFiles.read(s.server, "server.properties")).toEqual({ status: "missing" });
    expect(await host.textFiles.write(s.server, "server.properties", "x")).toEqual({
      status: "missing",
    });
    expect(await s.exists("server.properties")).toBe(false);
  });

  it("is reported too large beyond the size the caller allows, and left alone", async () => {
    const s = await seed({ "config/big.toml": "0123456789" });

    expect(await host.textFiles.read(s.server, "config/big.toml", { maxBytes: 9 })).toEqual({
      status: "too-large",
    });
    expect(await host.textFiles.write(s.server, "config/big.toml", "x", { maxBytes: 9 })).toEqual({
      status: "too-large",
    });
    expect(await s.content("config/big.toml")).toBe("0123456789");
  });

  it("is not followed when a link is in its place or on the way", async () => {
    const s = await seed({ "config/a.toml": "a = 1" });
    const elsewhere = await seed({ "secret.toml": "secret" });
    await symlink(path.join(elsewhere.dir, "secret.toml"), path.join(s.dir, "link.toml"), "file");
    await symlink(elsewhere.dir, path.join(s.dir, "plugins"), "dir");

    expect(await host.textFiles.read(s.server, "link.toml")).toEqual({ status: "not-plain" });
    expect(await host.textFiles.write(s.server, "link.toml", "mine")).toEqual({
      status: "not-plain",
    });
    expect(await host.textFiles.read(s.server, "plugins/secret.toml")).toEqual({
      status: "not-plain",
    });
    expect(await host.textFiles.write(s.server, "plugins/secret.toml", "mine")).toEqual({
      status: "not-plain",
    });
    expect(await elsewhere.content("secret.toml")).toBe("secret");
  });

  it.each(["../x.toml", "config/../../x.toml", "config//a.toml", "/etc/passwd", "config\\a.toml", ""])(
    "cannot be named as %j",
    async (name) => {
      const s = await seed({ "config/a.toml": "a = 1" });

      expect(await codeOf(host.textFiles.read(s.server, name))).toBe("INVALID_NAME");
      expect(await codeOf(host.textFiles.write(s.server, name, "x"))).toBe("INVALID_NAME");
    },
  );

  it("is created directly in the server's folder, and only there", async () => {
    const s = await seed({});

    await host.textFiles.create(s.server, "server.properties", "motd=Hi");
    expect(await s.content("server.properties")).toBe("motd=Hi");

    expect(await codeOf(host.textFiles.create(s.server, "../escaped.txt", "x"))).toBe(
      "INVALID_NAME",
    );
    expect(await codeOf(host.textFiles.create(s.server, "config/a.toml", "x"))).toBe(
      "INVALID_NAME",
    );
    expect(await exists(path.join(root, "run", "escaped.txt"))).toBe(false);
  });

  it("is created together with the folder of a server that has none yet", async () => {
    const server: ServerRef = { id: "65f000000000000000000002", projectKey: "proj", identifier: "fresh" };

    await host.textFiles.create(server, "server.properties", "motd=New");

    expect(await readFile(path.join(root, "run", "proj-fresh", "server.properties"), "utf-8")).toBe(
      "motd=New",
    );
  });

  it("is not created over a file that has the name already", async () => {
    const s = await seed({ "server.properties": "motd=Old" });

    await expect(host.textFiles.create(s.server, "server.properties", "x")).rejects.toThrow();

    expect(await s.content("server.properties")).toBe("motd=Old");
  });

  // Windows, where the panel only runs for development, cannot open a file
  // without following a link.
  it.skipIf(process.platform === "win32")(
    "is not created where a link that points to nothing has the name",
    async () => {
      const s = await seed({});
      const elsewhere = await seed({});
      await symlink(path.join(elsewhere.dir, "target.txt"), path.join(s.dir, "dangling.txt"), "file");

      await expect(host.textFiles.create(s.server, "dangling.txt", "x")).rejects.toThrow();

      expect(await elsewhere.exists("target.txt")).toBe(false);
    },
  );
});

describe("a file that is read as text", () => {
  it("is refused beyond the size the editor takes, without being read whole", async () => {
    const { TEXT_FILE_MAX_BYTES } = await import("@/host/limits");
    const s = await seed({ "logs/big.log": "x".repeat(TEXT_FILE_MAX_BYTES + 1), "small.txt": "fits" });

    await expect(host.files.read(s.server, "logs/big.log")).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(await host.files.read(s.server, "small.txt")).toEqual({ content: "fits", size: 4 });
  });

  it("is refused by the text files too, when the caller gives no limit", async () => {
    const { TEXT_FILE_MAX_BYTES } = await import("@/host/limits");
    const s = await seed({ "config/big.toml": "x".repeat(TEXT_FILE_MAX_BYTES + 1) });

    expect(await host.textFiles.read(s.server, "config/big.toml")).toEqual({ status: "too-large" });
  });
});

describe("a file that is saved", () => {
  it("is left as it was when the content is no text, and nothing else is left behind", async () => {
    const s = await seed({ "server.properties": "motd=Before" });

    await expect(host.files.write(s.server, "server.properties", {} as never)).rejects.toThrow();
    await expect(host.files.write(s.server, "server.properties", null as never)).rejects.toThrow();

    expect(await readFile(path.join(s.dir, "server.properties"), "utf-8")).toBe("motd=Before");
    expect(await readdir(s.dir)).toEqual(["server.properties"]);
  });

  it("is replaced in one step: the old file is never cut short", async () => {
    const s = await seed({ "server.properties": "motd=Before" });
    // As exact numbers: on Windows a file's id is 64 bits, more than a number
    // holds; two files whose ids differ only in the low bits read as one then.
    const before = await lstat(path.join(s.dir, "server.properties"), { bigint: true });

    await host.files.write(s.server, "server.properties", "motd=After");

    const after = await lstat(path.join(s.dir, "server.properties"), { bigint: true });
    expect(await readFile(path.join(s.dir, "server.properties"), "utf-8")).toBe("motd=After");
    // A new file took the name; the old one was not written into.
    expect(after.ino === before.ino && after.ino !== BigInt(0)).toBe(false);
    expect(await readdir(s.dir)).toEqual(["server.properties"]);
  });

  it.skipIf(process.platform === "win32")("keeps the mode of the file it replaces", async () => {
    const s = await seed({ "server.properties": "motd=Before" });
    const { chmod } = await import("node:fs/promises");
    await chmod(path.join(s.dir, "server.properties"), 0o640);

    await host.files.write(s.server, "server.properties", "motd=After");

    expect((await lstat(path.join(s.dir, "server.properties"))).mode & 0o777).toBe(0o640);
  });

  it("is written as an upload in one step as well", async () => {
    const s = await seed({ "mods/a.jar": "old" });

    await host.files.upload(s.server, "mods/a.jar", Buffer.from("new"));

    expect(await readFile(path.join(s.dir, "mods", "a.jar"), "utf-8")).toBe("new");
    expect(await readdir(path.join(s.dir, "mods"))).toEqual(["a.jar"]);
  });
});

describe("finding the text files of a server", () => {
  const query = { depth: 0, extensions: ["yml", "toml"], maxBytes: 100, limit: 100 };

  it("lists the files of a folder with one of the extensions", async () => {
    const s = await seed({
      "bukkit.yml": "a: 1",
      "Spigot.YML": "b: 2",
      "notes.txt": "no",
      ".hidden.yml": "no",
      "config/deep.toml": "no",
    });

    const found = await host.textFiles.find(s.server, { ...query, folder: "" });

    expect(found.files.map((file) => file.path).sort()).toEqual(["Spigot.YML", "bukkit.yml"]);
    expect(found.files.find((file) => file.path === "bukkit.yml")?.size).toBe(4);
    expect(found.counted).toBe(2);
  });

  it("looks as many levels below the folder as asked, with forward slashes in the paths", async () => {
    const s = await seed({
      "config/a.toml": "1",
      "config/mod/b.toml": "2",
      "config/mod/sub/c.toml": "3",
    });

    const paths = async (depth: number) =>
      (await host.textFiles.find(s.server, { ...query, folder: "config", depth })).files
        .map((file) => file.path)
        .sort();

    expect(await paths(0)).toEqual(["config/a.toml"]);
    expect(await paths(1)).toEqual(["config/a.toml", "config/mod/b.toml"]);
    expect(await paths(2)).toEqual(["config/a.toml", "config/mod/b.toml", "config/mod/sub/c.toml"]);
  });

  it("can leave out the files of the folder itself", async () => {
    const s = await seed({ "plugins/Loose.yml": "1", "plugins/Essentials/config.yml": "2" });

    const found = await host.textFiles.find(s.server, {
      ...query,
      folder: "plugins",
      depth: 2,
      skipTopLevel: true,
    });

    expect(found.files.map((file) => file.path)).toEqual(["plugins/Essentials/config.yml"]);
    expect(found.counted).toBe(1);
  });

  it("counts a file that is too large, without listing it", async () => {
    const s = await seed({ "config/big.toml": "0123456789", "config/small.toml": "1" });

    const found = await host.textFiles.find(s.server, { ...query, folder: "config", maxBytes: 5 });

    expect(found.files.map((file) => file.path)).toEqual(["config/small.toml"]);
    expect(found.counted).toBe(2);
  });

  it("stops after the number of files it may look at", async () => {
    const s = await seed({ "config/a.toml": "1", "config/b.toml": "2", "config/c.toml": "3" });

    const found = await host.textFiles.find(s.server, { ...query, folder: "config", limit: 2 });

    expect(found.files).toHaveLength(2);
    expect(found.counted).toBe(2);
  });

  it("does not look into a folder that is a link, nor list a file that is one", async () => {
    const s = await seed({ "config/a.toml": "1" });
    const elsewhere = await seed({ "secret.toml": "s", "Evil/config.yml": "s" });
    await symlink(elsewhere.dir, path.join(s.dir, "plugins"), "dir");
    await symlink(elsewhere.dir, path.join(s.dir, "config", "linked"), "dir");
    await symlink(
      path.join(elsewhere.dir, "secret.toml"),
      path.join(s.dir, "config", "link.toml"),
      "file",
    );

    const inPlugins = await host.textFiles.find(s.server, { ...query, folder: "plugins", depth: 2 });
    const inConfig = await host.textFiles.find(s.server, { ...query, folder: "config", depth: 2 });

    expect(inPlugins).toEqual({ files: [], counted: 0 });
    expect(inConfig.files.map((file) => file.path)).toEqual(["config/a.toml"]);
  });

  it("is an empty list for a folder that is not there", async () => {
    const s = await seed({});

    expect(await host.textFiles.find(s.server, { ...query, folder: "config" })).toEqual({
      files: [],
      counted: 0,
    });
  });

  it.each(["..", "../other", "config/..", "/etc", "a\\b"])(
    "refuses to look into %j",
    async (folder) => {
      const s = await seed({});

      expect(await codeOf(host.textFiles.find(s.server, { ...query, folder }))).toBe(
        "INVALID_NAME",
      );
    },
  );
});

describe("an add-on of a server", () => {
  it("is listed, uploaded, switched off and on, and removed by its file name", async () => {
    const s = await seed({ "mods/a.jar": "a" });

    const uploaded = await host.addons.upload(s.server, "mods", "b.jar", new Uint8Array([1, 2]));
    expect(uploaded).toMatchObject({ name: "b", filename: "b.jar", size: 2, enabled: true });
    expect(typeof uploaded.modifiedAt).toBe("number");

    await host.addons.setEnabled(s.server, "mods", "a.jar", false);
    expect(
      (await host.addons.list(s.server, "mods")).map((mod) => [mod.filename, mod.enabled]),
    ).toEqual([
      ["a.jar", false],
      ["b.jar", true],
    ]);

    await host.addons.setEnabled(s.server, "mods", "a.jar", true);
    await host.addons.remove(s.server, "mods", "b.jar");
    expect((await host.addons.list(s.server, "mods")).map((mod) => mod.filename)).toEqual([
      "a.jar",
    ]);
  });

  it.each(["../server.properties", "..", ".", "a/b.jar", "a\\b.jar", "", "nul\0.jar"])(
    "cannot be named as %j",
    async (name) => {
      const s = await seed({ "mods/a.jar": "a", "server.properties": "motd=Hi" });

      expect(await codeOf(host.addons.upload(s.server, "mods", name, new Uint8Array(1)))).toBe(
        "INVALID_NAME",
      );
      expect(await codeOf(host.addons.remove(s.server, "mods", name))).toBe("INVALID_NAME");
      expect(await codeOf(host.addons.setEnabled(s.server, "mods", name, false))).toBe(
        "INVALID_NAME",
      );
      expect(await codeOf(host.addons.setEnabled(s.server, "mods", name, true))).toBe(
        "INVALID_NAME",
      );

      expect(await s.content("server.properties")).toBe("motd=Hi");
      expect(await s.content("mods/a.jar")).toBe("a");
    },
  );

  it("cannot be the folder of the switched-off add-ons, nor any hidden name", async () => {
    const s = await seed({ "mods/a.jar": "a", "mods/.disabled/b.jar": "b" });

    expect(await codeOf(host.addons.remove(s.server, "mods", ".disabled"))).toBe("INVALID_NAME");
    expect(await codeOf(host.addons.setEnabled(s.server, "mods", ".disabled", false))).toBe(
      "INVALID_NAME",
    );
    expect(
      await codeOf(host.addons.upload(s.server, "mods", ".hidden.jar", new Uint8Array(1))),
    ).toBe("INVALID_NAME");

    expect(await s.content("mods/.disabled/b.jar")).toBe("b");
    expect(await s.exists("mods/.hidden.jar")).toBe(false);
  });

  /** A stream of `parts`, one after the other as they are pulled; then `end` (close, or fail with it). */
  function streamOf(parts: Uint8Array[], end?: Error) {
    const pulled = { count: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const part = parts[pulled.count++];
          if (part) controller.enqueue(part);
          else if (end) controller.error(end);
          else controller.close();
        },
        cancel() {
          pulled.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, pulled };
  }

  it("is put in place from a stream, a piece at a time, as from bytes", async () => {
    const s = await seed({ "mods/a.jar": "a" });
    const parts = [Buffer.from("one-"), Buffer.from("two-"), Buffer.from("three")];
    const { stream, pulled } = streamOf(parts);

    const uploaded = await host.addons.uploadStream(s.server, "mods", "b.jar", stream);

    expect(uploaded).toMatchObject({ name: "b", filename: "b.jar", size: 13, enabled: true });
    expect(await s.content("mods/b.jar")).toBe("one-two-three");
    expect(pulled.count).toBe(4);
    // Nothing is left beside it.
    expect((await readdir(path.join(s.dir, "mods"))).sort()).toEqual(["a.jar", "b.jar"]);
  });

  it("from a stream that fails leaves the add-on before as it was, and nothing beside it", async () => {
    const s = await seed({ "mods/a.jar": "the one before" });
    const { stream } = streamOf([Buffer.from("half")], new Error("The staged file cannot be read"));

    await expect(host.addons.uploadStream(s.server, "mods", "a.jar", stream)).rejects.toThrow(
      "The staged file cannot be read",
    );

    expect(await s.content("mods/a.jar")).toBe("the one before");
    expect(await readdir(path.join(s.dir, "mods"))).toEqual(["a.jar"]);
  });

  it.each(["../server.properties", ".hidden.jar", ".disabled"])(
    "from a stream cannot be named as %j, and the stream is let go of unread",
    async (name) => {
      const s = await seed({ "mods/a.jar": "a", "server.properties": "motd=Hi" });
      const { stream, pulled } = streamOf([Buffer.from("x")]);

      expect(await codeOf(host.addons.uploadStream(s.server, "mods", name, stream))).toBe("INVALID_NAME");

      expect(pulled.count).toBe(0);
      expect(pulled.cancelled).toBe(true);
      expect(await s.content("server.properties")).toBe("motd=Hi");
    },
  );

  it("is of one of the three kinds", async () => {
    const s = await seed({ "config/a.toml": "a = 1" });

    expect(await codeOf(host.addons.list(s.server, "config" as never))).toBe("INVALID_NAME");
    expect(await codeOf(host.addons.remove(s.server, "../config" as never, "a.toml"))).toBe(
      "INVALID_NAME",
    );
    expect(await codeOf(host.addons.list(s.server, "constructor" as never))).toBe("INVALID_NAME");

    expect(await s.content("config/a.toml")).toBe("a = 1");
  });
});

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

describe("a folder of a server as a zip", () => {
  it("holds all that is in it: hidden files and empty folders too", async () => {
    const s = await seed({ "world/level.dat": "level", "world/data/a.dat": "a", "world/.hidden": "h" });
    await mkdir(path.join(s.dir, "world", "empty"));

    const download = await host.files.downloadZip(s.server, "world");
    const zip = await bytesOf(download.stream);

    expect(download.filename).toBe("world.zip");
    // Entry names are stored uncompressed in a zip.
    for (const name of ["level.dat", "data/a.dat", ".hidden", "empty/"]) {
      expect(zip.includes(Buffer.from(name)), name).toBe(true);
    }
    expect(zip.includes(Buffer.from("world/"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps the mode and the time of each file and folder", async () => {
    const s = await seed({ "world/start.sh": "#!/bin/sh", "world/level.dat": "level" });
    const { chmod, utimes } = await import("node:fs/promises");
    await chmod(path.join(s.dir, "world", "start.sh"), 0o755);
    await chmod(path.join(s.dir, "world", "level.dat"), 0o640);
    await mkdir(path.join(s.dir, "world", "data"));
    await chmod(path.join(s.dir, "world", "data"), 0o750);
    const then = new Date("2024-03-04T05:06:08Z");
    await utimes(path.join(s.dir, "world", "level.dat"), then, then);

    const zip = await bytesOf((await host.files.downloadZip(s.server, "world")).stream);

    const entries = await zipEntries(zip);
    expect(entries["start.sh"].mode).toBe(0o755);
    expect(entries["level.dat"].mode).toBe(0o640);
    expect(entries["data/"].mode).toBe(0o750);
    expect(entries["level.dat"].modified.getTime()).toBe(then.getTime());
  });
});

/** Mode and time of each entry of a zip. */
async function zipEntries(zip: Buffer): Promise<Record<string, { mode: number; modified: Date }>> {
  const yauzl = (await import("yauzl")).default;
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zip, { lazyEntries: true }, (err, file) => {
      if (err || !file) return reject(err);
      const found: Record<string, { mode: number; modified: Date }> = {};
      file.on("entry", (entry) => {
        found[entry.fileName] = {
          mode: (entry.externalFileAttributes >>> 16) & 0o777,
          modified: entry.getLastModDate(),
        };
        file.readEntry();
      });
      file.on("end", () => resolve(found));
      file.on("error", reject);
      file.readEntry();
    });
  });
}

// What is in a server's folder is written by the game, its mods and plugins.
// Any name in there may be a link to somewhere else on the host.
describe("a link in a server's folder", () => {
  const NOT_PLAIN = "Not a plain file in the server's folder";

  async function linked() {
    const s = await seed({ "config/a.toml": "a = 1", "mods/real.jar": "real" });
    const outside = path.join(root, `elsewhere-${++counter}`);
    await mkdir(path.join(outside, "inner"), { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "secret");
    await writeFile(path.join(outside, "inner", "deep.txt"), "deep");
    // A link in place of a file, one in place of a folder.
    await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "link.txt"), "file");
    await symlink(outside, path.join(s.dir, "linked"), "dir");
    return { s, outside };
  }

  async function untouched(dir: string): Promise<void> {
    expect(await readdir(dir)).toEqual(["inner", "secret.txt"]);
    expect(await readdir(path.join(dir, "inner"))).toEqual(["deep.txt"]);
    expect(await readFile(path.join(dir, "secret.txt"), "utf-8")).toBe("secret");
    expect(await readFile(path.join(dir, "inner", "deep.txt"), "utf-8")).toBe("deep");
  }

  it("is listed as the one name it is, with nothing of what is behind it", async () => {
    const { s } = await linked();

    const tree = await host.files.tree(s.server);

    expect(tree.map((node) => node.name)).toEqual(["config", "mods", "link.txt", "linked"]);
    expect(tree.find((node) => node.name === "link.txt")).toMatchObject({
      isDirectory: false,
      size: 0,
    });
    const folderLink = tree.find((node) => node.name === "linked")!;
    expect(folderLink).toMatchObject({ isDirectory: false, size: 0 });
    expect(folderLink.children).toBeUndefined();
  });

  it("is not read and not downloaded, nor is anything behind it", async () => {
    const { s } = await linked();

    await expect(host.files.read(s.server, "link.txt")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.read(s.server, "linked/secret.txt")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.read(s.server, "linked/inner/deep.txt")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.download(s.server, "link.txt")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.download(s.server, "linked/secret.txt")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.downloadZip(s.server, "linked")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.downloadZip(s.server, "linked/inner")).rejects.toThrow(NOT_PLAIN);
  });

  it("is left out of the zip of the folder it is in", async () => {
    const { s } = await linked();
    await symlink(path.join(s.dir, "linked"), path.join(s.dir, "config", "again"), "dir");

    const zip = await bytesOf((await host.files.downloadZip(s.server, ".")).stream);

    expect(zip.includes(Buffer.from("config/a.toml"))).toBe(true);
    for (const name of ["secret.txt", "deep.txt", "link.txt", "linked", "again"]) {
      expect(zip.includes(Buffer.from(name)), name).toBe(false);
    }
  });

  it("is not written through, by a write or an upload", async () => {
    const { s, outside } = await linked();
    const bytes = new Uint8Array([1, 2, 3]);

    await expect(host.files.write(s.server, "link.txt", "mine")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.write(s.server, "linked/secret.txt", "mine")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.write(s.server, "linked/new.txt", "mine")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.write(s.server, "linked/new/deep.txt", "mine")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.upload(s.server, "link.txt", bytes)).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.upload(s.server, "linked/secret.txt", bytes)).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.upload(s.server, "linked/new.bin", bytes)).rejects.toThrow(NOT_PLAIN);

    await untouched(outside);
  });

  it("is removed as the link it is; nothing behind it is removed", async () => {
    const { s, outside } = await linked();

    await expect(host.files.remove(s.server, "linked/secret.txt")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.remove(s.server, "linked/inner")).rejects.toThrow(NOT_PLAIN);
    await host.files.remove(s.server, "linked");
    await host.files.remove(s.server, "link.txt");

    await untouched(outside);
    expect(await lstat(path.join(s.dir, "linked")).catch(() => null)).toBeNull();
    expect(await lstat(path.join(s.dir, "link.txt")).catch(() => null)).toBeNull();
  });

  it("is moved as the link it is; nothing is moved into or out of what is behind it", async () => {
    const { s, outside } = await linked();

    await expect(host.files.move(s.server, "config/a.toml", "linked/a.toml")).rejects.toThrow(NOT_PLAIN);
    await expect(host.files.move(s.server, "config/a.toml", "linked/new/a.toml")).rejects.toThrow(
      NOT_PLAIN,
    );
    await expect(host.files.move(s.server, "linked/secret.txt", "stolen.txt")).rejects.toThrow(NOT_PLAIN);
    await host.files.move(s.server, "link.txt", "config/renamed.txt");

    await untouched(outside);
    expect(await s.content("config/a.toml")).toBe("a = 1");
    expect(await s.exists("stolen.txt")).toBe(false);
    expect((await lstat(path.join(s.dir, "config", "renamed.txt"))).isSymbolicLink()).toBe(true);
  });

  it("is not looked behind where it stands for a folder of add-ons", async () => {
    const { s, outside } = await linked();
    await writeFile(path.join(outside, "theirs.jar"), "theirs");
    await mkdir(path.join(outside, ".disabled"));
    await writeFile(path.join(outside, ".disabled", "off.jar"), "off");
    await symlink(outside, path.join(s.dir, "plugins"), "dir");
    const bytes = new Uint8Array([1, 2, 3]);

    expect(await host.addons.list(s.server, "plugins")).toEqual([]);
    await expect(host.addons.upload(s.server, "plugins", "mine.jar", bytes)).rejects.toThrow(NOT_PLAIN);
    await host.addons.remove(s.server, "plugins", "theirs.jar");
    await host.addons.remove(s.server, "plugins", "off.jar");
    await expect(host.addons.setEnabled(s.server, "plugins", "theirs.jar", false)).rejects.toThrow();
    await expect(host.addons.setEnabled(s.server, "plugins", "off.jar", true)).rejects.toThrow();

    expect((await readdir(outside)).sort()).toEqual([".disabled", "inner", "secret.txt", "theirs.jar"]);
    expect(await readdir(path.join(outside, ".disabled"))).toEqual(["off.jar"]);
  });

  it("is not looked behind where it stands for the folder of switched-off add-ons", async () => {
    const { s, outside } = await linked();
    await writeFile(path.join(outside, "theirs.jar"), "theirs");
    await symlink(outside, path.join(s.dir, "mods", ".disabled"), "dir");

    expect((await host.addons.list(s.server, "mods")).map((mod) => mod.filename)).toEqual(["real.jar"]);
    await expect(host.addons.setEnabled(s.server, "mods", "real.jar", false)).rejects.toThrow(NOT_PLAIN);
    await expect(host.addons.setEnabled(s.server, "mods", "theirs.jar", true)).rejects.toThrow();
    await host.addons.remove(s.server, "mods", "theirs.jar");

    expect(await s.content("mods/real.jar")).toBe("real");
    expect((await readdir(outside)).sort()).toEqual(["inner", "secret.txt", "theirs.jar"]);
  });

  // A pipe waits for someone at its other end: opened like a file, it would
  // hold the caller up for good.
  it.skipIf(process.platform === "win32")(
    "is as little read or written as a pipe that has the name of a file",
    async () => {
      const s = await seed({ "config/a.toml": "a = 1" });
      execFileSync("mkfifo", [path.join(s.dir, "config", "pipe.toml")]);

      await expect(host.files.read(s.server, "config/pipe.toml")).rejects.toThrow(NOT_PLAIN);
      await expect(host.files.download(s.server, "config/pipe.toml")).rejects.toThrow(NOT_PLAIN);
      await expect(host.files.write(s.server, "config/pipe.toml", "x")).rejects.toThrow(NOT_PLAIN);
      expect(await host.textFiles.read(s.server, "config/pipe.toml")).toEqual({ status: "not-plain" });
      expect(await host.textFiles.write(s.server, "config/pipe.toml", "x")).toEqual({
        status: "not-plain",
      });
      const zip = await bytesOf((await host.files.downloadZip(s.server, "config")).stream);
      expect(zip.includes(Buffer.from("a.toml"))).toBe(true);
      expect(zip.includes(Buffer.from("pipe.toml"))).toBe(false);
    },
    5000,
  );

  it("is listed as an add-on of no size, removed as the link it is and never written through", async () => {
    const { s, outside } = await linked();
    await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "mods", "link.jar"), "file");

    expect(
      (await host.addons.list(s.server, "mods")).map((mod) => [mod.filename, mod.size]),
    ).toEqual([
      ["link.jar", 0],
      ["real.jar", 4],
    ]);
    await expect(
      host.addons.upload(s.server, "mods", "link.jar", new Uint8Array([1, 2, 3])),
    ).rejects.toThrow(NOT_PLAIN);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
    });
    await expect(host.addons.uploadStream(s.server, "mods", "link.jar", stream)).rejects.toThrow(NOT_PLAIN);
    await host.addons.remove(s.server, "mods", "link.jar");

    await untouched(outside);
    expect(await lstat(path.join(s.dir, "mods", "link.jar")).catch(() => null)).toBeNull();
  });
});
