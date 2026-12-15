import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createLocalHost } from "@/host/local";
import { guardHost } from "@/host/guard";
import { answerError, createHandlers, fitTree, type Handlers, type RunnerTransfersApi } from "@/host/runner/handlers";
import type { FileNode, ServerRef } from "@/host/types";
import { ADDON_MAX_BYTES } from "@/host/limits";

// The file manager's, the add-ons' and the server folder's orders as the
// runner carries them out, on a real folder behind the guard. The runner
// works out every path itself: whatever an order names, nothing outside the
// server's folder is read, written, moved or removed, and no link is
// followed. Whoever signed the order.

let root: string;
let handlers: Handlers;
let counter = 0;
/** What the panel has for the runner to fetch, and what the runner sent it, by transfer id. */
const fromPanel = new Map<string, Uint8Array>();
const toPanel = new Map<string, { bytes: Uint8Array; size?: number }>();
/** What arrives for the runner piece by piece, as a test makes it, by transfer id. */
const arrivals = new Map<string, ReadableStream<Uint8Array>>();
const received: { id: string; maxBytes: number; size?: number }[] = [];

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

/** The runner's transfers, in memory: what the tests want here is what the orders do with them. */
const transfers: RunnerTransfersApi = {
  receive(id, options) {
    received.push({ id, maxBytes: options.maxBytes, ...(options.size !== undefined ? { size: options.size } : {}) });
    const arriving = arrivals.get(id);
    if (arriving) return { stream: arriving, done: Promise.resolve({ bytes: 0, sha256: "" }) };
    const bytes = fromPanel.get(id);
    if (!bytes) throw new Error("No such transfer");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength) controller.enqueue(bytes);
        controller.close();
      },
    });
    return { stream, done: Promise.resolve({ bytes: bytes.byteLength, sha256: "" }) };
  },
  async send(id, source, options) {
    const bytes = await bytesOf(source);
    toPanel.set(id, { bytes, ...(options.size !== undefined ? { size: options.size } : {}) });
    return { bytes: bytes.byteLength, sha256: "" };
  },
};

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-runner-files-"));
  const dirOf = (projectKey: string, identifier: string) => path.join(root, "run", `${projectKey}-${identifier}`);
  const host = createLocalHost({
    docker: {} as never,
    storage: {
      getDataDir: () => path.join(root, "run"),
      getBackupDir: () => path.join(root, "backup"),
      getUploadDir: () => path.join(root, "upload"),
      getServerDataPath: dirOf,
      resolveServerDataPath: async (projectKey, identifier) => dirOf(projectKey, identifier),
      ensureServerDir: async () => {},
      deleteServerDir: async (projectKey, identifier) => {
        await rm(dirOf(projectKey, identifier), { recursive: true, force: true });
      },
      getServerDirSize: async () => 0,
    },
  });
  handlers = createHandlers({ host: guardHost(host), transfers });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seed(files: Record<string, string> = {}) {
  const server: ServerRef = { id: "65f000000000000000000001", projectKey: "proj", identifier: `mc-${++counter}` };
  const dir = path.join(root, "run", `proj-${server.identifier}`);
  await mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content, "utf-8");
  }
  return { server, dir };
}

/** A folder next to the servers' with a secret in it, and a server with links into it. */
async function linked() {
  const s = await seed({ "config/a.toml": "a = 1" });
  const outside = path.join(root, `elsewhere-${++counter}`);
  await mkdir(path.join(outside, "inner"), { recursive: true });
  await writeFile(path.join(outside, "secret.txt"), "secret");
  await writeFile(path.join(outside, "inner", "deep.txt"), "deep");
  await symlink(path.join(outside, "secret.txt"), path.join(s.dir, "link.txt"), "file");
  await symlink(outside, path.join(s.dir, "linked"), "dir");
  return { ...s, outside };
}

async function untouched(dir: string): Promise<void> {
  expect((await readdir(dir)).sort()).toEqual(["inner", "secret.txt"]);
  expect(await readdir(path.join(dir, "inner"))).toEqual(["deep.txt"]);
  expect(await readFile(path.join(dir, "secret.txt"), "utf-8")).toBe("secret");
  expect(await readFile(path.join(dir, "inner", "deep.txt"), "utf-8")).toBe("deep");
}

/** The code the panel would be told, as the runner answers a failed order. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return answerError(err).code;
  }
  throw new Error("The order was carried out");
}

let ids = 0;
function transferId(): string {
  return `t${String(++ids).padStart(21, "0")}`;
}

describe("file orders", () => {
  it("list, read, write, move, remove, upload and download inside the server's folder", async () => {
    const s = await seed({ "config/a.toml": "a = 1", "logs/latest.log": "line" });

    const tree = (await handlers["files.tree"]({ server: s.server })) as FileNode[];
    expect(tree.map((n) => n.path)).toEqual(["config", "logs"]);
    expect(tree[0].children?.map((n) => n.path)).toEqual(["config/a.toml"]);

    expect(await handlers["files.read"]({ server: s.server, path: "config/a.toml" })).toEqual({
      content: "a = 1",
      size: 5,
    });
    await handlers["files.write"]({ server: s.server, path: "config/b.toml", content: "b = 2" });
    expect(await readFile(path.join(s.dir, "config", "b.toml"), "utf-8")).toBe("b = 2");
    await handlers["files.move"]({ server: s.server, from: "config/b.toml", to: "b.toml" });
    expect(await readFile(path.join(s.dir, "b.toml"), "utf-8")).toBe("b = 2");
    await handlers["files.remove"]({ server: s.server, path: "b.toml" });
    await expect(stat(path.join(s.dir, "b.toml"))).rejects.toThrow();

    const up = transferId();
    fromPanel.set(up, new Uint8Array([1, 2, 3, 4]));
    await handlers["files.upload"]({ server: s.server, path: "world/level.dat", transfer: up, size: 4 });
    expect([...(await readFile(path.join(s.dir, "world", "level.dat")))]).toEqual([1, 2, 3, 4]);
    expect(received.at(-1)).toMatchObject({ id: up, size: 4 });

    const down = transferId();
    await handlers["files.download"]({ server: s.server, path: "logs/latest.log", transfer: down });
    expect(toPanel.get(down)).toEqual({ bytes: Buffer.from("line"), size: 4 });

    const zip = transferId();
    await handlers["files.downloadZip"]({ server: s.server, path: "config", transfer: zip });
    const bytes = toPanel.get(zip)!.bytes;
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(Buffer.from(bytes).includes(Buffer.from("a.toml"))).toBe(true);
  });

  it("send no more of a file than it had when the download began", async () => {
    const s = await seed({ "logs/latest.log": "0123456789" });
    const down = transferId();
    await handlers["files.download"]({ server: s.server, path: "logs/latest.log", transfer: down });
    expect(toPanel.get(down)?.size).toBe(10);
  });

  it.each([
    ["a path up and out", "../outside.txt"],
    ["a path up and out on the way", "config/../../outside.txt"],
    ["an absolute path", path.join(os.tmpdir(), "outside.txt")],
    ["an absolute path in the folder's notation", "/etc/passwd"],
  ])("refuse %s", async (_what, bad) => {
    const s = await seed({ "config/a.toml": "a = 1" });
    const server = s.server;
    const up = transferId();
    fromPanel.set(up, new Uint8Array([1]));

    for (const order of [
      () => handlers["files.read"]({ server, path: bad }),
      () => handlers["files.write"]({ server, path: bad, content: "x" }),
      () => handlers["files.remove"]({ server, path: bad }),
      () => handlers["files.move"]({ server, from: bad, to: "x.txt" }),
      () => handlers["files.move"]({ server, from: "config/a.toml", to: bad }),
      () => handlers["files.upload"]({ server, path: bad, transfer: up }),
      () => handlers["files.download"]({ server, path: bad, transfer: transferId() }),
      () => handlers["files.downloadZip"]({ server, path: bad, transfer: transferId() }),
    ]) {
      expect(await refusal(order())).toMatch(/^(OUTSIDE_SERVER_DIR|INVALID_NAME|REFUSED)$/);
    }
    expect(await readFile(path.join(s.dir, "config", "a.toml"), "utf-8")).toBe("a = 1");
    await expect(stat(path.join(root, "run", "outside.txt"))).rejects.toThrow();
  });

  it("follow no link: a link is not read, written through, downloaded or zipped", async () => {
    const { server, dir, outside } = await linked();
    const up = transferId();
    fromPanel.set(up, new Uint8Array([9, 9]));

    for (const order of [
      () => handlers["files.read"]({ server, path: "link.txt" }),
      () => handlers["files.read"]({ server, path: "linked/secret.txt" }),
      () => handlers["files.write"]({ server, path: "link.txt", content: "mine" }),
      () => handlers["files.write"]({ server, path: "linked/new.txt", content: "mine" }),
      () => handlers["files.upload"]({ server, path: "linked/new.bin", transfer: up }),
      () => handlers["files.upload"]({ server, path: "link.txt", transfer: up }),
      () => handlers["files.download"]({ server, path: "link.txt", transfer: transferId() }),
      () => handlers["files.download"]({ server, path: "linked/inner/deep.txt", transfer: transferId() }),
      () => handlers["files.downloadZip"]({ server, path: "linked", transfer: transferId() }),
      () => handlers["files.remove"]({ server, path: "linked/secret.txt" }),
      () => handlers["files.move"]({ server, from: "linked/secret.txt", to: "stolen.txt" }),
      () => handlers["files.move"]({ server, from: "config/a.toml", to: "linked/a.toml" }),
    ]) {
      await expect(order()).rejects.toThrow();
    }
    const zip = transferId();
    await handlers["files.downloadZip"]({ server, path: ".", transfer: zip });
    for (const name of ["secret.txt", "deep.txt", "link.txt", "linked"]) {
      expect(Buffer.from(toPanel.get(zip)!.bytes).includes(Buffer.from(name)), name).toBe(false);
    }
    const tree = (await handlers["files.tree"]({ server })) as FileNode[];
    expect(tree.find((n) => n.name === "linked")).toMatchObject({ isDirectory: false, size: 0 });
    expect(tree.find((n) => n.name === "linked")?.children).toBeUndefined();
    await untouched(outside);
    await expect(stat(path.join(dir, "stolen.txt"))).rejects.toThrow();
  });

  it.each([".", "", "config/..", "./"])("refuse to remove the server's folder itself, named %j", async (itself) => {
    const s = await seed({ "config/a.toml": "a = 1", "world/level.dat": "w" });
    expect(await refusal(handlers["files.remove"]({ server: s.server, path: itself }))).toBe("REFUSED");
    expect(await readFile(path.join(s.dir, "config", "a.toml"), "utf-8")).toBe("a = 1");
    expect(await readFile(path.join(s.dir, "world", "level.dat"), "utf-8")).toBe("w");
  });

  it("remove a link as the link it is, and nothing behind it", async () => {
    const { server, dir, outside } = await linked();
    await handlers["files.remove"]({ server, path: "linked" });
    await handlers["files.remove"]({ server, path: "link.txt" });
    expect((await readdir(dir)).sort()).toEqual(["config"]);
    await untouched(outside);
  });

  it("refuse a server reference that would name another folder", async () => {
    const s = await seed();
    for (const server of [
      { ...s.server, identifier: ".." },
      { ...s.server, projectKey: "../proj" },
      { ...s.server, identifier: "mc/../../x" },
    ]) {
      expect(await refusal(handlers["files.tree"]({ server }))).toBe("INVALID_SERVER_REF");
      expect(await refusal(handlers["serverDir.remove"]({ server }))).toBe("INVALID_SERVER_REF");
    }
  });

  it("take no field more or less than they have", async () => {
    const s = await seed();
    expect(await refusal(handlers["files.read"]({ server: s.server, path: "a", extra: 1 }))).toBe("REFUSED");
    expect(await refusal(handlers["files.write"]({ server: s.server, path: "a" }))).toBe("REFUSED");
    expect(await refusal(handlers["files.upload"]({ server: s.server, path: "a", transfer: "x" }))).toBe("REFUSED");
  });

  it("take no more than an upload may have", async () => {
    const s = await seed();
    const up = transferId();
    fromPanel.set(up, new Uint8Array([1]));
    await handlers["files.upload"]({ server: s.server, path: "a.bin", transfer: up });
    expect(received.at(-1)?.maxBytes).toBeGreaterThan(0);
    expect(received.at(-1)?.maxBytes).toBeLessThanOrEqual(20 * 1024 ** 3);
  });
});

describe("add-on orders", () => {
  it("list, upload, disable, enable and remove an add-on", async () => {
    const s = await seed({ "mods/a.jar": "a" });
    const up = transferId();
    fromPanel.set(up, new Uint8Array([7, 7, 7]));
    const added = await handlers["addons.upload"]({ server: s.server, kind: "mods", filename: "b.jar", transfer: up, size: 3 });
    expect(added).toMatchObject({ filename: "b.jar", size: 3, enabled: true });
    await handlers["addons.setEnabled"]({ server: s.server, kind: "mods", filename: "b.jar", enabled: false });
    const listed = (await handlers["addons.list"]({ server: s.server, kind: "mods" })) as { filename: string; enabled: boolean }[];
    expect(listed.map((a) => [a.filename, a.enabled]).sort()).toEqual([
      ["a.jar", true],
      ["b.jar", false],
    ]);
    await handlers["addons.remove"]({ server: s.server, kind: "mods", filename: "a.jar" });
    expect((await readdir(path.join(s.dir, "mods"))).filter((n) => n !== ".disabled")).toEqual([]);
  });

  it("take no add-on larger than the panel takes", async () => {
    const s = await seed();
    const up = transferId();
    fromPanel.set(up, new Uint8Array([1]));
    await handlers["addons.upload"]({ server: s.server, kind: "mods", filename: "c.jar", transfer: up });
    expect(received.at(-1)?.maxBytes).toBe(ADDON_MAX_BYTES);
    expect(ADDON_MAX_BYTES).toBeLessThan(256 * 1024 * 1024);
  });

  it("write an add-on as it arrives, never whole in memory, and give it its name once all of it is there", async () => {
    const s = await seed({ "mods/big.jar": "the one before" });
    const mods = path.join(s.dir, "mods");
    const piece = 1024 * 1024;
    const up = transferId();
    let sent = 0;
    let seenAtThird: { name: string; size: number }[] = [];
    arrivals.set(
      up,
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (sent === 4) return controller.close();
            if (sent === 3) {
              // Asked for the fourth piece: what came before it is on the disk already.
              seenAtThird = await Promise.all(
                (await readdir(mods)).map(async (name) => ({ name, size: (await stat(path.join(mods, name))).size })),
              );
            }
            controller.enqueue(new Uint8Array(piece).fill(++sent));
          },
        },
        { highWaterMark: 0 },
      ),
    );

    const added = await handlers["addons.upload"]({ server: s.server, kind: "mods", filename: "big.jar", transfer: up, size: 4 * piece });

    expect(added).toMatchObject({ name: "big", filename: "big.jar", size: 4 * piece, enabled: true });
    expect(seenAtThird).toContainEqual({ name: "big.jar", size: "the one before".length });
    const beside = seenAtThird.filter((f) => f.name !== "big.jar");
    expect(beside).toHaveLength(1);
    expect(beside[0].name).toMatch(/^\.aethera-.*\.tmp$/);
    expect(beside[0].size).toBeGreaterThanOrEqual(piece);
    expect(await readdir(mods)).toEqual(["big.jar"]);
    expect((await readFile(path.join(mods, "big.jar"))).at(-1)).toBe(4);
  });

  it("remove what an upload killed long ago left beside the add-ons", async () => {
    const s = await seed({ "mods/a.jar": "a", "mods/.aethera-0123456789ab.tmp": "half of an add-on" });
    const mods = path.join(s.dir, "mods");
    const old = new Date(Date.now() - 24 * 60 * 60_000);
    await utimes(path.join(mods, ".aethera-0123456789ab.tmp"), old, old);
    const up = transferId();
    arrivals.set(up, new Blob(["b"]).stream());

    await handlers["addons.upload"]({ server: s.server, kind: "mods", filename: "b.jar", transfer: up, size: 1 });

    expect((await readdir(mods)).sort()).toEqual(["a.jar", "b.jar"]);
  });

  it("leave nothing of an add-on that breaks off on its way: no part under its name, and the one before whole", async () => {
    const s = await seed({ "mods/a.jar": "the one before" });
    const breaking = () => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < 2) controller.enqueue(new Uint8Array(1024 * 1024));
          else controller.error(new Error("The panel cannot be reached"));
        },
      });
    };
    for (const filename of ["a.jar", "new.jar"]) {
      const up = transferId();
      arrivals.set(up, breaking());
      await expect(
        handlers["addons.upload"]({ server: s.server, kind: "mods", filename, transfer: up }),
      ).rejects.toThrow("The panel cannot be reached");
    }
    expect(await readdir(path.join(s.dir, "mods"))).toEqual(["a.jar"]);
    expect(await readFile(path.join(s.dir, "mods", "a.jar"), "utf-8")).toBe("the one before");
  });

  it("stop an add-on at the most one may hold while it arrives, and keep nothing of it", async () => {
    const s = await seed();
    const up = transferId();
    const part = new Uint8Array(16 * 1024 * 1024);
    let sent = 0;
    arrivals.set(
      up,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > ADDON_MAX_BYTES) return controller.close();
          sent += part.byteLength;
          controller.enqueue(part);
        },
      }),
    );
    await expect(
      handlers["addons.upload"]({ server: s.server, kind: "mods", filename: "huge.jar", transfer: up }),
    ).rejects.toMatchObject({ code: "TOO_LARGE", limit: ADDON_MAX_BYTES });
    expect(await readdir(path.join(s.dir, "mods")).catch(() => [])).toEqual([]);
  });

  it.each([
    ["a name that is not one", { kind: "mods", filename: "../x.jar" }],
    ["a hidden name", { kind: "mods", filename: ".x.jar" }],
    ["the folder of what is switched off", { kind: "mods", filename: ".disabled" }],
    ["a kind that is not one", { kind: "../world", filename: "x.jar" }],
  ])("refuse %s before anything of the add-on arrives", async (_what, upload) => {
    const s = await seed();
    const up = transferId();
    fromPanel.set(up, new Uint8Array([1]));
    const before = received.length;
    expect(await refusal(handlers["addons.upload"]({ server: s.server, ...upload, transfer: up }))).toMatch(
      /^(INVALID_NAME|REFUSED)$/,
    );
    expect(received.length).toBe(before);
  });

  it.each(["../x.jar", "mods/x.jar", "/x.jar", "..", ".hidden.jar"])("refuse the name %j", async (name) => {
    const s = await seed({ "mods/a.jar": "a" });
    const up = transferId();
    fromPanel.set(up, new Uint8Array([1]));
    expect(await refusal(handlers["addons.upload"]({ server: s.server, kind: "mods", filename: name, transfer: up }))).toMatch(
      /^(INVALID_NAME|REFUSED)$/,
    );
    expect(await refusal(handlers["addons.remove"]({ server: s.server, kind: "mods", filename: name }))).toMatch(
      /^(INVALID_NAME|REFUSED)$/,
    );
    expect(await readFile(path.join(s.dir, "mods", "a.jar"), "utf-8")).toBe("a");
  });

  it("refuse a kind that is not one", async () => {
    const s = await seed();
    expect(await refusal(handlers["addons.list"]({ server: s.server, kind: "../world" }))).toBe("REFUSED");
  });
});

describe("the server folder's removal", () => {
  it("removes the server's folder and only that", async () => {
    const s = await seed({ "a.txt": "a" });
    const other = await seed({ "b.txt": "b" });
    await handlers["serverDir.remove"]({ server: s.server });
    await expect(stat(s.dir)).rejects.toThrow();
    expect(await readFile(path.join(other.dir, "b.txt"), "utf-8")).toBe("b");
  });
});

describe("what a failure tells the panel", () => {
  it("passes on a message the host wrote for the user, and nothing of other errors", () => {
    expect(answerError(new Error("Cannot read a directory"))).toEqual({
      code: "HOST_MESSAGE",
      message: "Cannot read a directory",
    });
    const notPlain = new Error("Not a plain file in the server's folder");
    notPlain.name = "NotAPlainFileError";
    expect(answerError(notPlain).code).toBe("HOST_MESSAGE");
    expect(answerError(new TypeError("x is not a function")).code).toBe("FAILED");
    expect(answerError(Object.assign(new Error("EACCES: permission denied"), { errno: -13 })).code).toBe("FAILED");
  });
});

describe("a tree too large for an answer", () => {
  function wide(count: number, prefix = ""): FileNode[] {
    return Array.from({ length: count }, (_, i) => ({
      name: `f${i}`,
      path: `${prefix}f${i}`,
      isDirectory: false,
      size: 1,
      modifiedAt: 1,
    }));
  }

  it("keeps the levels nearest the top", () => {
    const tree: FileNode[] = [
      { name: "a", path: "a", isDirectory: true, size: 0, modifiedAt: 1, children: wide(10, "a/") },
      ...wide(5),
    ];
    const fitted = fitTree(tree, { maxNodes: 8, maxBytes: 1024 * 1024 });
    expect(fitted.map((n) => n.name)).toEqual(["a", "f0", "f1", "f2", "f3", "f4"]);
    expect(fitted[0].children).toHaveLength(2);
    // The folder whose entries were cut says so; one that is whole does not.
    expect(fitted[0].truncated).toBe(true);
    expect(fitTree(tree, { maxNodes: 100, maxBytes: 1024 * 1024 })[0].truncated).toBeUndefined();
  });

  it("stays under its size in bytes", () => {
    const fitted = fitTree(wide(10_000), { maxNodes: 50_000, maxBytes: 64 * 1024 });
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(64 * 1024);
    expect(fitted.length).toBeGreaterThan(100);
  });

  it("leaves a tree that fits as it is", () => {
    const tree = wide(3);
    expect(fitTree(tree, { maxNodes: 10, maxBytes: 1024 * 1024 })).toEqual(tree);
  });
});
