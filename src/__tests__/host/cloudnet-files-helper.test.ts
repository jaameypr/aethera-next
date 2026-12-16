import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmod, link, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { FilesClient } from "@/host/cloudnet/files/client";
import { Incoming, line, sendBody } from "@/host/cloudnet/files/frames";
import { runFilesHelper } from "@/host/cloudnet/files/main";
import { FOLDER_LIST_MAX } from "@/host/protocol/cloudnet-files";
import { filesStand, gathered, pieces, type FilesStand } from "./cloudnet-files-stand";

// The files helper of a CloudNet node: it does all work on the files of a
// static service, as the user CloudNet itself runs as. A plugin may write
// anything into that folder. Whoever may see the files of one service must
// still never be shown, nor be able to change, anything outside of it.

const S = "Survival-1";
let stand: FilesStand;
let client: FilesClient;

beforeEach(async () => {
  stand = await filesStand();
  client = stand.client;
});
afterEach(() => stand.close());

const at = (...parts: string[]) => path.join(stand.folder, ...parts);
const refused = (code: string) => ({ code });

/** A request that no client of ours writes, as it is. */
function raw(text: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(stand.socketPath, () => socket.write(`${text}\n`));
    let said = "";
    socket.on("data", (chunk) => (said += chunk));
    socket.on("end", () => resolve(JSON.parse(said.split("\n")[0]) as Record<string, unknown>));
    socket.on("error", reject);
  });
}

describe("the files of a static service", () => {
  it("are listed with what each is, CloudNet's own folder left out", async () => {
    await mkdir(at("world"));
    await mkdir(at(".wrapper"));
    await writeFile(at("server.properties"), "motd=hi");
    await symlink(stand.outside, at("linked"), "dir");
    const { entries, truncated } = await client.list(S, []);
    expect(truncated).toBe(false);
    expect(entries.map(({ name, kind, size }) => [name, kind, size]).sort()).toEqual([
      ["linked", "link", 0],
      ["server.properties", "file", 7],
      ["world", "folder", expect.any(Number)],
    ]);
  });

  it("are written whole, read, renamed and removed", async () => {
    await client.write(S, ["plugins", "new", "a.yml"], pieces("a: ", "1"));
    expect(await readFile(at("plugins", "new", "a.yml"), "utf-8")).toBe("a: 1");
    expect((await client.readText(S, ["plugins", "new", "a.yml"])).toString()).toBe("a: 1");
    await client.write(S, ["plugins", "new", "a.yml"], pieces());
    expect(await readFile(at("plugins", "new", "a.yml"), "utf-8")).toBe("");
    await client.mkdir(S, ["empty", "below"]);
    await client.rename(S, ["plugins", "new"], ["empty", "moved"]);
    expect(await readdir(at("empty"))).toEqual(["below", "moved"]);
    await client.remove(S, ["empty"]);
    expect(await readdir(stand.folder)).toEqual(["plugins"]);
  });

  // Only a system with modes can keep CloudNet's user from a file, and root is kept from none.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "are said to be gone in part where a folder could not be removed whole",
    async () => {
      await mkdir(at("world", "region"), { recursive: true });
      await writeFile(at("world", "region", "r.0.0.mca"), "x");
      await chmod(at("world", "region"), 0o500);
      try {
        await expect(client.remove(S, ["world"])).rejects.toMatchObject(refused("NOT_ALL_REMOVED"));
        // One file is there or gone: nothing of it can be left.
        await expect(client.remove(S, ["world", "region", "r.0.0.mca"])).rejects.not.toMatchObject(refused("NOT_ALL_REMOVED"));
      } finally {
        await chmod(at("world", "region"), 0o700);
      }
    },
  );

  it("arrive in one piece, however large", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 5, "abc");
    await client.write(S, ["big.bin"], pieces(big));
    const { size, bytes } = await client.read(S, ["big.bin"]);
    expect(size).toBe(big.byteLength);
    expect((await gathered(bytes)).equals(big)).toBe(true);
  });

  it("keep what they were when a write breaks off", async () => {
    await writeFile(at("a.txt"), "before");
    async function* broken() {
      yield Buffer.from("half");
      throw new Error("The panel went away");
    }
    await expect(client.write(S, ["a.txt"], broken())).rejects.toThrow(/went away/);
    await expect.poll(() => readdir(stand.folder)).toEqual(["a.txt"]);
    expect(await readFile(at("a.txt"), "utf-8")).toBe("before");
  });

  it("are never overwritten by a new folder or a moved file", async () => {
    await writeFile(at("a"), "a");
    await writeFile(at("b"), "b");
    await expect(client.rename(S, ["a"], ["b"])).rejects.toMatchObject(refused("FILE_EXISTS"));
    await expect(client.mkdir(S, ["a"])).rejects.toMatchObject(refused("FILE_EXISTS"));
    expect(await readFile(at("b"), "utf-8")).toBe("b");
  });

  it("are saved only over the version the edit began with", async () => {
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    await client.write(S, ["a.yml"], pieces("one"), "none");
    await expect(client.write(S, ["a.yml"], pieces("x"), "none")).rejects.toMatchObject(refused("FILE_CHANGED"));
    await client.write(S, ["a.yml"], pieces("two"), sha("one"));
    await expect(client.write(S, ["a.yml"], pieces("x"), sha("one"))).rejects.toMatchObject(refused("FILE_CHANGED"));
    await expect(client.write(S, ["gone.yml"], pieces("x"), sha("one"))).rejects.toMatchObject(refused("FILE_CHANGED"));
    expect(await readFile(at("a.yml"), "utf-8")).toBe("two");
    expect(await readdir(stand.folder)).toEqual(["a.yml"]);
  });

  it("are not opened as text above the editor's size", async () => {
    await writeFile(at("big.log"), Buffer.alloc(5 * 1024 * 1024 + 1));
    await expect(client.readText(S, ["big.log"])).rejects.toMatchObject(refused("TOO_LARGE"));
  });

  it("are only there for a service with a folder: nothing is made for another", async () => {
    await expect(client.write("Lobby-1", ["a"], pieces("x"))).rejects.toMatchObject(refused("NOT_FOUND"));
    await expect(client.mkdir("Lobby-1", ["a"])).rejects.toMatchObject(refused("NOT_FOUND"));
    await expect(client.list("Lobby-1", [])).rejects.toMatchObject(refused("NOT_FOUND"));
    expect(await readdir(stand.services)).toEqual([S]);
  });
});

describe("a link a plugin put there", () => {
  beforeEach(async () => {
    await writeFile(path.join(stand.outside, "secret.txt"), "secret");
    await symlink(stand.outside, at("linked"), "dir");
    await symlink(path.join(stand.outside, "secret.txt"), at("file-link"), "file");
  });

  it("is not read through, as a file or as a folder on the way", async () => {
    await expect(client.readText(S, ["file-link"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.read(S, ["linked", "secret.txt"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.list(S, ["linked"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.pack(S, ["linked"], false)).rejects.toMatchObject(refused("LINK_REFUSED"));
  });

  it("is not written through", async () => {
    await expect(client.write(S, ["file-link"], pieces("x"))).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.write(S, ["linked", "new.txt"], pieces("x"))).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.mkdir(S, ["linked", "new"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await writeFile(at("a"), "a");
    await expect(client.rename(S, ["a"], ["linked", "a"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.rename(S, ["linked", "secret.txt"], ["mine"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    expect(await readdir(stand.outside)).toEqual(["secret.txt"]);
    expect(await readFile(path.join(stand.outside, "secret.txt"), "utf-8")).toBe("secret");
  });

  it("goes as the link it is: nothing behind it is removed", async () => {
    await expect(client.remove(S, ["linked", "secret.txt"])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await client.remove(S, ["linked"]);
    await client.remove(S, ["file-link"]);
    expect(await readdir(stand.folder)).toEqual([]);
    expect(await readdir(stand.outside)).toEqual(["secret.txt"]);
  });

  it("is not followed in place of the service's own folder, nor above it", async () => {
    await writeFile(path.join(stand.outside, "x"), "x");
    await symlink(stand.outside, path.join(stand.services, "Evil-1"), "dir");
    await expect(client.list("Evil-1", [])).rejects.toMatchObject(refused("NOT_FOUND"));
    await expect(client.readText("Evil-1", ["x"])).rejects.toMatchObject(refused("NOT_FOUND"));
    // CloudNet's user may even turn "services" itself into a link.
    await mkdir(path.join(stand.outside, S));
    await rename(stand.services, `${stand.services}-moved`);
    await symlink(stand.outside, stand.services, "dir");
    await expect(client.list(S, [])).rejects.toMatchObject(refused("LINK_REFUSED"));
    await expect(client.write(S, ["y"], pieces("y"))).rejects.toMatchObject(refused("LINK_REFUSED"));
    await rm(stand.services);
    await rename(`${stand.services}-moved`, stand.services);
  });
});

describe("the links of a template", () => {
  const T = { prefix: "Lobby", name: "default" };
  const SHOWN = "local/templates/Lobby/default";
  let template: string;
  const inside = (...parts: string[]) => path.join(template, ...parts);
  const links = (parts: string[] = [], below = true) => client.links({ ...T, path: parts, below });

  beforeEach(async () => {
    template = path.join(stand.root, "local", "templates", "Lobby", "default");
    await mkdir(inside("plugins", "a"), { recursive: true });
    await writeFile(inside("plugins", "a", "config.yml"), "a");
    await writeFile(path.join(stand.outside, "keep.txt"), "keep");
  });

  it("are none where there is none, and none where there is no such template or folder", async () => {
    expect(await links()).toEqual({ links: [], whole: true });
    expect(await links(["plugins"])).toEqual({ links: [], whole: true });
    expect(await links(["nothing", "here"])).toEqual({ links: [], whole: true });
    expect(await links(["plugins", "a", "config.yml", "x"])).toEqual({ links: [], whole: true });
    expect(await client.links({ prefix: "None", name: "default", path: [], below: true })).toEqual({ links: [], whole: true });
  });

  it("are found however deep, to a folder, a file or nowhere, and none is gone through", async () => {
    // One that leads to its own folder would never end.
    await symlink(inside("plugins"), inside("plugins", "a", "up"), "dir");
    await symlink(path.join(stand.outside, "keep.txt"), inside("file-link"), "file");
    await symlink(path.join(stand.outside, "nowhere"), inside("dangling"), "file");
    const found = await links();
    expect(found.whole).toBe(true);
    expect([...found.links].sort()).toEqual([`${SHOWN}/dangling`, `${SHOWN}/file-link`, `${SHOWN}/plugins/a/up`]);
    expect((await links(["plugins"])).links).toEqual([`${SHOWN}/plugins/a/up`]);
  });

  it("are looked for on the way to a file only, where that is asked: one beside it is no matter", async () => {
    await symlink(stand.outside, inside("linked"), "dir");
    expect(await links(["plugins", "a", "config.yml"], false)).toEqual({ links: [], whole: true });
    // The file itself may be one: CloudNet then removes the link alone.
    expect(await links(["linked"], false)).toEqual({ links: [], whole: true });
    expect((await links(["linked", "keep.txt"], false)).links).toEqual([`${SHOWN}/linked`]);
    expect((await links(["linked"])).links).toEqual([`${SHOWN}/linked`]);
  });

  it("are found above the template too: its own folder, its prefix, or all templates", async () => {
    const templates = path.join(stand.root, "local", "templates");
    for (const [from, shown] of [
      [template, SHOWN],
      [path.join(templates, "Lobby"), "local/templates/Lobby"],
      [templates, "local/templates"],
    ] as const) {
      await rename(from, `${from}-moved`);
      await symlink(`${from}-moved`, from, "dir");
      expect((await links()).links, shown).toEqual([shown]);
      expect((await links(["plugins", "x"], false)).links, shown).toEqual([shown]);
      await rm(from);
      await rename(`${from}-moved`, from);
    }
  });

  it("are named up to a few, and it says that there is more", async () => {
    for (let i = 0; i < 12; i++) await symlink(stand.outside, inside(`l${i}`), "dir");
    const found = await links();
    expect(found.links).toHaveLength(10);
    expect(found.whole).toBe(false);
  });

  it("are not said to be none where it could not look: too deep, or named too long to show", async () => {
    const deep = Array.from({ length: 70 }, () => "d");
    await mkdir(inside(...deep), { recursive: true });
    expect(await links()).toEqual({ links: [], whole: false });
    expect((await links(deep)).whole).toBe(false);
    expect((await links([...deep, "x"], false)).whole).toBe(false);
  });

  it.skipIf(process.platform === "win32")("are said on one plain line, whatever their names hold", async () => {
    await symlink(stand.outside, inside("a\nb\u001b[31m"), "dir");
    await mkdir(inside("f".repeat(250), "g".repeat(250)), { recursive: true });
    await symlink(stand.outside, inside("f".repeat(250), "g".repeat(250), "h"), "dir");
    const [first, second] = [...(await links()).links].sort();
    expect(first).toBe(`${SHOWN}/a?b?[31m`);
    expect(second).toHaveLength(512);
    expect(second.startsWith(`${SHOWN}/fff`)).toBe(true);
    expect(second.endsWith("…")).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("are not said to be none where a folder's name is no text, and cannot be asked for", async () => {
    await mkdir(Buffer.concat([Buffer.from(`${template}/`), Buffer.from([0xff, 0x61])]));
    expect(await links()).toEqual({ links: [], whole: false });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("are not said to be none where a folder is closed to CloudNet's user", async () => {
    await chmod(inside("plugins"), 0);
    try {
      expect(await links()).toEqual({ links: [], whole: false });
    } finally {
      await chmod(inside("plugins"), 0o755);
    }
  });
});

describe("a request the runner would never write", () => {
  it.each([
    ["another service's files by a path", { op: "read", service: S, path: "../Other-1/ops.json", text: true }],
    ["CloudNet's config", { op: "read", service: S, path: "../../../config.json", text: true }],
    ["an absolute path", { op: "list", service: S, path: "/etc" }],
    ["a service that is a path", { op: "list", service: "../..", path: "" }],
    ["the key a service speaks to its node with", { op: "read", service: S, path: ".wrapper/wrapper.json", text: true }],
    ["the service's whole folder removed", { op: "remove", service: S, path: "" }],
    ["something else", { op: "run", service: S, path: "a" }],
  ])("is refused: %s", async (_what, request) => {
    await mkdir(at(".wrapper"));
    await writeFile(at(".wrapper", "wrapper.json"), "key");
    expect(await raw(JSON.stringify(request))).toMatchObject({ ok: false, code: "REFUSED" });
    expect(await readdir(stand.folder)).toEqual([".wrapper"]);
  });

  it("is refused when it is no request at all", async () => {
    expect(await raw("{")).toMatchObject({ ok: false, code: "REFUSED" });
    expect(await raw("x".repeat(70_000))).toMatchObject({ ok: false });
  });
});

describe("who asks", () => {
  it("is checked before a byte is read", async () => {
    const guarded = await filesStand({ admit: async () => "The helper takes requests from the runner's user only" });
    try {
      await expect(guarded.client.list(S, [])).rejects.toMatchObject(refused("REFUSED"));
    } finally {
      await guarded.close();
    }
  });

  it("is told when the node has no such helper yet", async () => {
    const none = new FilesClient({ socketPath: process.platform === "win32" ? "\\\\.\\pipe\\aethera-none" : "/nonexistent/s" });
    await expect(none.list(S, [])).rejects.toMatchObject(refused("FILES_HELPER_MISSING"));
  });
});

describe("the helper's answer", () => {
  /** A helper a plugin has taken over: it answers every request with `line`. */
  async function answering<T>(line: string, ask: (client: FilesClient) => Promise<T>): Promise<T> {
    const name = `aethera-taken-${randomBytes(6).toString("hex")}`;
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(stand.root, "t");
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.write(`${line}\n`));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      return await ask(new FilesClient({ socketPath }));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const listed = (entries: string) => `{"ok":true,"entries":${entries},"truncated":false}`;

  it("takes the largest list there is, its names as long as they go", async () => {
    const name = (i: number) => `${String(i).padStart(4, "0")}${'"'.repeat(251)}`;
    const entries = Array.from({ length: FOLDER_LIST_MAX }, (_, i) => ({ name: name(i), kind: "file", size: Number.MAX_SAFE_INTEGER, modifiedAt: 1_700_000_000_000 }));
    const { entries: got } = await answering(listed(JSON.stringify(entries)), (c) => c.list(S, []));
    expect(got).toHaveLength(FOLDER_LIST_MAX);
  });

  // Small on the wire, and many times that once it is parsed.
  it.each([
    ["lists in lists", `${"[".repeat(1_000_000)}${"]".repeat(1_000_000)}`],
    ["empty lists", `[${"[],".repeat(800_000)}[]]`],
    ["empty objects", `[${"{},".repeat(800_000)}{}]`],
  ])("is not parsed when it is made of %s", async (_what, entries) => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      await expect(answering(listed(entries), (c) => c.list(S, []))).rejects.toMatchObject(refused("HELPER_UNREACHABLE"));
      expect(parse.mock.calls.filter(([text]) => text.length > 100_000)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it("may be long for a list only", async () => {
    const long = `{"ok":true,"processes":0,"x":"${"x".repeat(100_000)}"}`;
    await expect(answering(long, (c) => c.working(S))).rejects.toMatchObject(refused("HELPER_UNREACHABLE"));
    expect(await answering(long.replace(/x{10,}/, "x"), (c) => c.working(S))).toBe(0);
  });

  it("is asked for two lists at a time, and for the next also after one that failed", async () => {
    const name = `aethera-slow-${randomBytes(6).toString("hex")}`;
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(stand.root, "t");
    const asked: net.Socket[] = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => asked.push(socket));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const slow = new FilesClient({ socketPath });
      const all = Array.from({ length: 4 }, () => slow.list(S, []).then((l) => l.entries.length, (err: { code: string }) => err.code));
      for (const [i, there] of [2, 3, 4, 4].entries()) {
        await vi.waitFor(() => expect(asked).toHaveLength(there));
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(asked).toHaveLength(there);
        asked[i].end(i === 0 ? "no answer\n" : `${listed("[]")}\n`);
      }
      expect(await Promise.all(all)).toEqual(["HELPER_UNREACHABLE", 0, 0, 0]);
    } finally {
      for (const socket of asked) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("is the same in however many pieces it comes, and what comes after it is kept", async () => {
    const pieces = ["{\"a\":\"\u00e4", "b", "c\"}\nrest", " of it\n", "too long"].map((text) => Buffer.from(text));
    // A letter of two bytes in two pieces.
    const incoming = new Incoming(Readable.from([pieces[0].subarray(0, 7), pieces[0].subarray(7), ...pieces.slice(1)]), 1000);
    expect(await incoming.line(100)).toBe('{"a":"\u00e4bc"}');
    expect(await incoming.line(11)).toBe("rest of it");
    await expect(incoming.line(7)).rejects.toThrow("A line of more than 7 bytes");
  });
});

describe("a helper that hangs", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Something in the helper's place, which a plugin can stop: it is the same user. */
  async function inItsPlace(answer: (socket: net.Socket) => void | Promise<void>) {
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\aethera-hangs-${process.pid}` : path.join(stand.outside, "s");
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => void answer(socket));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return {
      client: new FilesClient({ socketPath, silenceMaxMs: 60 }),
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  it("is noticed by its silence, before it answers and in the middle of a file", async () => {
    const dead = await inItsPlace(() => {});
    await expect(dead.client.measure(S)).rejects.toMatchObject(refused("HELPER_UNREACHABLE"));
    await dead.close();
    const half = await inItsPlace((socket) => void socket.write(Buffer.concat([Buffer.from(line({ ok: true, size: 9 })), Buffer.from([0, 0, 0, 9, 65])])));
    const { bytes, close } = await half.client.read(S, ["a"]);
    await expect(gathered(bytes)).rejects.toMatchObject(refused("HELPER_UNREACHABLE"));
    close();
    await half.close();
  });

  it("is not one that says it is still at work, however long that takes", async () => {
    const slow = await inItsPlace(async (socket) => {
      for (let i = 0; i < 12; i++) {
        socket.write(line({ alive: true }));
        await wait(15);
      }
      socket.write(line({ ok: true, entries: 1, bytes: 2 }));
    });
    expect(await slow.client.measure(S)).toEqual({ entries: 1, bytes: 2 });
    await slow.close();
  });

  it("says so itself while it is at work, and then says nothing in between any more", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let said = "";
    output.on("data", (chunk: Buffer) => (said += chunk.toString("latin1")));
    input.write(`${JSON.stringify({ op: "list", service: S, path: "" })}\n`);
    await runFilesHelper({
      input,
      output,
      admit: async () => null,
      root: async () => {
        await wait(60);
        return stand.root;
      },
      log: () => {},
      aliveMs: 10,
    });
    const lines = said.trim().split("\n");
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.slice(0, -1).every((one) => one === '{"alive":true}')).toBe(true);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: true, entries: [] });
  });

  it("says so between two pieces of a body, which stays what it is", async () => {
    const through = new PassThrough();
    const incoming = new Incoming(through, 60);
    const slow = async function* () {
      yield Buffer.from("one ");
      await wait(150);
      yield Buffer.from("two");
      return { skipped: 4 };
    };
    const sent = sendBody(through, slow(), () => ({ code: "x", message: "" }), 10);
    const parts: Buffer[] = [];
    const body = incoming.body();
    let next = await body.next();
    for (; !next.done; next = await body.next()) parts.push(next.value);
    await sent;
    expect(Buffer.concat(parts).toString()).toBe("one two");
    expect(next.value).toMatchObject({ ok: true, skipped: 4 });
  });
});

describe("a restore's folders", () => {
  const B = "0123456789abcdef01234567";
  const limits = { entries: 100, bytes: 1_000_000 };

  async function packed(): Promise<Buffer> {
    return gathered((await client.pack(S, [], true)).bytes);
  }

  it("take the service's place in one step, and give it back", async () => {
    await mkdir(at("world", "region"), { recursive: true });
    await writeFile(at("world", "region", "r.0.0.mca"), "old world");
    await mkdir(at(".wrapper"));
    await writeFile(at(".wrapper", "wrapper.json"), "key");
    const tar = await packed();
    await writeFile(at("world", "region", "r.0.0.mca"), "new world");
    await writeFile(at("since.txt"), "made since");

    await client.unpack(S, B, limits, pieces(tar));
    expect(await readFile(at("world", "region", "r.0.0.mca"), "utf-8")).toBe("new world");
    await client.swap(S, B);
    expect(await readFile(at("world", "region", "r.0.0.mca"), "utf-8")).toBe("old world");
    // What came after the backup is gone; CloudNet's own folder is the one that was there.
    expect((await readdir(stand.folder)).sort()).toEqual([".wrapper", "world"]);

    await client.swapBack(S, B);
    expect(await readFile(at("world", "region", "r.0.0.mca"), "utf-8")).toBe("new world");
    expect((await readdir(stand.folder)).sort()).toEqual([".wrapper", "since.txt", "world"]);
    await client.settle(S, B);
    await client.clear();
    expect(await readdir(stand.services)).toEqual([S]);
  });

  it("are none of the service's once it is settled, whatever is in them, and go for good", async () => {
    await writeFile(at("a"), "a");
    const tar = await packed();
    const deep = at("plugins", ...Array.from({ length: 130 }, () => "d"));
    await mkdir(deep, { recursive: true });
    await writeFile(path.join(deep, "x"), "x");
    await mkdir(at("shut", "below"), { recursive: true });
    await writeFile(at("shut", "below", "x"), "x");
    await writeFile(path.join(stand.outside, "kept"), "x");
    await symlink(stand.outside, at("shut", "linked"), "dir");
    await chmod(at("shut", "below"), 0o500);
    await chmod(at("shut"), 0o000);
    await client.unpack(S, B, limits, pieces(tar));
    await client.swap(S, B);
    await client.settle(S, B);
    const names = await readdir(stand.services);
    expect(names.filter((name) => name !== S)).toEqual([expect.stringMatching(/^\.aethera-left-/)]);
    await client.clear();
    expect(await readdir(stand.services)).toEqual([S]);
    expect(await readdir(stand.outside)).toContain("kept");
  });

  it("are the service's own again where the swap never ended, though CloudNet made one in its place", async () => {
    await writeFile(at("a"), "the world");
    await client.unpack(S, B, limits, pieces(await packed()));
    await rename(stand.folder, path.join(stand.services, `.aethera-old-${B}`));
    await mkdir(stand.folder);
    await writeFile(at("eula.txt"), "fresh");
    await client.settle(S, B);
    expect(await readdir(stand.folder)).toEqual(["a"]);
    await client.clear();
    expect(await readdir(stand.services)).toEqual([S]);
  });

  it("never leave the service without a folder, also when the node went down in the middle of a swap", async () => {
    await writeFile(at("a"), "a");
    await client.unpack(S, B, limits, pieces(await packed()));
    // Between the two renames.
    await rename(stand.folder, path.join(stand.services, `.aethera-old-${B}`));
    expect(await client.working(S)).toBe(0);
    await client.settle(S, B);
    await client.clear();
    expect(await readdir(stand.services)).toEqual([S]);
    expect(await readFile(at("a"), "utf-8")).toBe("a");
  });

  it("are refused a link in place of what was unpacked", async () => {
    await writeFile(at("a"), "a");
    await symlink(stand.outside, path.join(stand.services, `.aethera-restore-${B}`), "dir");
    await expect(client.swap(S, B)).rejects.toMatchObject(refused("NOT_FOUND"));
    expect(await readFile(at("a"), "utf-8")).toBe("a");
  });
});

describe("what a service's folder holds", () => {
  it("is measured without what links lead to", async () => {
    await writeFile(path.join(stand.outside, "big"), Buffer.alloc(5000));
    await symlink(stand.outside, at("linked"), "dir");
    await mkdir(at("world"));
    await writeFile(at("world", "a"), Buffer.alloc(100));
    expect(await client.measure(S)).toEqual({ entries: 2, bytes: 100 });
    expect(await client.free(S)).toBeGreaterThan(0);
    await expect(client.free("Nope-1")).rejects.toMatchObject(refused("NOT_FOUND"));
  });

  it("is packed without links, and says how much it left out", async () => {
    await symlink(stand.outside, at("linked"), "dir");
    await writeFile(at("a"), "a");
    await link(at("a"), at("b"));
    const { bytes } = await client.pack(S, [], true);
    let end;
    for (;;) {
      const { done, value } = await bytes.next();
      if (done) {
        end = value;
        break;
      }
    }
    expect(end).toMatchObject({ entries: 2, bytes: 2, skipped: 1, cut: 0 });
  });
});
