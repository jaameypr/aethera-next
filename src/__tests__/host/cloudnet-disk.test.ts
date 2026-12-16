import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { HostError } from "@/host/errors";
import { ORDER_RESULTS } from "@/host/protocol/messages";
import { createBackupHandlers } from "@/host/cloudnet/backups/handlers";
import { BackupStore } from "@/host/cloudnet/backups/store";
import { createFilesHandlers } from "@/host/cloudnet/files/handlers";
import { FilesClient } from "@/host/cloudnet/files/client";
import { Turns } from "@/host/cloudnet/turns";
import { RunnerTransfers } from "@/host/runner/transfer";
import { filesStand, gathered, pieces, type FilesStand } from "./cloudnet-files-stand";

// The runner's orders for a service's files and backups, over the real files
// helper: what the panel names is checked again here, and what goes back has
// the shape the panel reads.

const S = "Survival-1";
const T = "t".repeat(22);
const ID = "a".repeat(24);

let stand: FilesStand;
let sent: { bytes: Buffer; size?: number }[];
let coming: Buffer;
let busy: string | null;

beforeEach(async () => {
  stand = await filesStand();
  sent = [];
  coming = Buffer.alloc(0);
  busy = null;
});
afterEach(() => stand.close());

interface Opened {
  stream: ReadableStream<Uint8Array>;
  size?: number;
  close: () => void;
}

/** The panel's end of a transfer. */
const transfers = {
  async send(_id: string, stream: ReadableStream<Uint8Array>, o: { size?: number }) {
    sent.push({ bytes: await gathered(stream as unknown as AsyncIterable<Uint8Array>), ...(o.size !== undefined ? { size: o.size } : {}) });
    return { bytes: 0, sha256: "" };
  },
  async sendOpened(id: string, open: () => Promise<Opened>) {
    const { stream, size, close } = await open();
    try {
      return await transfers.send(id, stream, { maxBytes: 0, size });
    } finally {
      close();
    }
  },
  receive(_id: string, o: { maxBytes: number; size?: number }) {
    const bytes = coming;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        if (o.size !== undefined && o.size !== bytes.byteLength) return c.error(new Error("The panel sends more than the order said"));
        if (bytes.byteLength) c.enqueue(new Uint8Array(bytes));
        c.close();
      },
    });
    return { stream, done: Promise.resolve({ bytes: bytes.byteLength, sha256: "" }), abort: vi.fn() };
  },
} as unknown as RunnerTransfers;

const files = (through: RunnerTransfers = transfers, client = stand.client) =>
  createFilesHandlers({
    files: client,
    transfers: through,
    cloudnetDir: stand.root,
    change: async (service, work) => {
      if (service === busy) throw new HostError("BACKUP_BUSY", "restored");
      return work();
    },
  });
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

describe("the orders for a service's files", () => {
  it("list, read and save a text, each with the answer the panel reads", async () => {
    const h = files();
    await h["cloudnet.files.mkdir"]({ service: S, path: "plugins" });
    const first = await h["cloudnet.files.write"]({ service: S, path: "plugins/a.yml", content: "wörld: 1", seen: "none" });
    expect(ORDER_RESULTS["cloudnet.files.write"](first)).toEqual({ version: sha("wörld: 1") });
    const read = await h["cloudnet.files.read"]({ service: S, path: "plugins/a.yml" });
    expect(ORDER_RESULTS["cloudnet.files.read"](read)).toEqual({ content: "wörld: 1", version: sha("wörld: 1") });
    await expect(h["cloudnet.files.write"]({ service: S, path: "plugins/a.yml", content: "x", seen: "none" })).rejects.toMatchObject({
      code: "FILE_CHANGED",
    });
    await h["cloudnet.files.rename"]({ service: S, from: "plugins/a.yml", to: "plugins/b.yml" });
    const listed = await h["cloudnet.files.list"]({ service: S, path: "plugins" });
    expect(ORDER_RESULTS["cloudnet.files.list"](listed)).toMatchObject({ entries: [{ name: "b.yml", kind: "file", size: 9 }], truncated: false });
    await h["cloudnet.files.remove"]({ service: S, path: "plugins" });
    expect(await h["cloudnet.files.list"]({ service: S, path: "" })).toMatchObject({ entries: [] });
  });

  it("say which links a template holds, each with the answer the panel reads", async () => {
    const template = path.join(stand.root, "local", "templates", "Lobby", "default");
    await mkdir(template, { recursive: true });
    await symlink(stand.outside, path.join(template, "world"), "dir");
    const asked = { prefix: "Lobby", name: "default", path: "", below: true };
    expect(ORDER_RESULTS["cloudnet.files.links"](await files()["cloudnet.files.links"](asked))).toEqual({
      links: ["local/templates/Lobby/default/world"],
      whole: true,
    });
    await expect(files()["cloudnet.files.links"]({ ...asked, prefix: "../services" })).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("open nothing as text that is none, so that saving it changes no byte of it", async () => {
    await writeFile(path.join(stand.folder, "a.jar"), Buffer.from([0x50, 0x4b, 0xff, 0xfe]));
    await writeFile(path.join(stand.folder, "b.dat"), Buffer.from("a\0b"));
    await writeFile(path.join(stand.folder, "bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
    const h = files();
    await expect(h["cloudnet.files.read"]({ service: S, path: "a.jar" })).rejects.toMatchObject({ code: "NOT_TEXT" });
    await expect(h["cloudnet.files.read"]({ service: S, path: "b.dat" })).rejects.toMatchObject({ code: "NOT_TEXT" });
    const { content } = (await h["cloudnet.files.read"]({ service: S, path: "bom.txt" })) as { content: string };
    await h["cloudnet.files.write"]({ service: S, path: "bom.txt", content });
    expect(await readFile(path.join(stand.folder, "bom.txt"))).toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
  });

  it("take an upload whole or not at all", async () => {
    const h = files();
    coming = randomBytes(3_000_000);
    await h["cloudnet.files.upload"]({ service: S, path: "world.zip", transfer: T, size: coming.byteLength });
    expect((await readFile(path.join(stand.folder, "world.zip"))).equals(coming)).toBe(true);
    const before = coming;
    coming = randomBytes(10);
    await expect(h["cloudnet.files.upload"]({ service: S, path: "world.zip", transfer: T, size: 11 })).rejects.toThrow();
    expect((await readFile(path.join(stand.folder, "world.zip"))).equals(before)).toBe(true);
    await expect(h["cloudnet.files.upload"]({ service: S, path: "big", transfer: T, size: 2 ** 52 })).rejects.toMatchObject({ code: "TOO_LARGE" });
  });

  it("send a file as it is, and a folder with all that is in it", async () => {
    const h = files();
    const jar = randomBytes(700_000);
    await mkdir(path.join(stand.folder, "plugins", "cache"), { recursive: true });
    await writeFile(path.join(stand.folder, "plugins", "a.jar"), jar);
    await writeFile(path.join(stand.folder, "plugins", "cache", "b.txt"), "kept");
    await h["cloudnet.files.download"]({ service: S, path: "plugins/a.jar", transfer: T });
    expect(sent[0].size).toBe(jar.byteLength);
    expect(sent[0].bytes.equals(jar)).toBe(true);
    await h["cloudnet.files.download"]({ service: S, path: "plugins", transfer: T });
    expect(sent[1].size).toBeUndefined();
    const tar = gunzipSync(sent[1].bytes).toString("latin1");
    for (const one of ["a.jar", "cache/b.txt", "kept"]) expect(tar).toContain(one);
    await expect(h["cloudnet.files.download"]({ service: S, path: "nope", transfer: T })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("change nothing while the service's folder is being replaced, and still show it", async () => {
    await writeFile(path.join(stand.folder, "a.txt"), "x");
    busy = S;
    const h = files();
    const at = { service: S, path: "a.txt" };
    for (const [order, args] of [
      ["cloudnet.files.write", { ...at, content: "y" }],
      ["cloudnet.files.mkdir", { service: S, path: "new" }],
      ["cloudnet.files.rename", { service: S, from: "a.txt", to: "b.txt" }],
      ["cloudnet.files.remove", at],
      ["cloudnet.files.upload", { ...at, transfer: T }],
    ] as const) {
      await expect(h[order](args), order).rejects.toMatchObject({ code: "BACKUP_BUSY" });
    }
    expect(await h["cloudnet.files.read"](at)).toMatchObject({ content: "x" });
  });

  it("refuse what leaves the folder before the helper is asked", async () => {
    const h = files();
    for (const bad of ["../x", "/etc/passwd", "a/../../x", "a//b", ".wrapper/wrapper.json", "a\0b", ""]) {
      await expect(h["cloudnet.files.read"]({ service: S, path: bad }), bad).rejects.toMatchObject({ code: "REFUSED" });
      await expect(h["cloudnet.files.upload"]({ service: S, path: bad, transfer: T }), bad).rejects.toMatchObject({ code: "REFUSED" });
    }
    await expect(h["cloudnet.files.list"]({ service: "../x-1", path: "" })).rejects.toMatchObject({ code: "REFUSED" });
    await expect(h["cloudnet.files.list"]({ service: S, path: "", more: 1 })).rejects.toMatchObject({ code: "REFUSED" });
    expect(stand.log).toEqual([]);
  });
});

describe("downloads that are refused", () => {
  beforeEach(async () => {
    await mkdir(path.join(stand.folder, "world"));
    await writeFile(path.join(stand.folder, "world", "r.mca"), randomBytes(3_000_000));
    await writeFile(path.join(stand.folder, "empty"), "");
  });

  // Nobody read a byte of these: ending such a stream is heard by nobody behind it.
  it.each(["world", "world/r.mca", "empty"])("give back what they held, so that the files are still there for others: %s", async (wanted) => {
    const refusing = {
      async sendOpened(_id: string, open: () => Promise<Opened>) {
        const { stream, close } = await open();
        await stream.cancel();
        close();
        throw new HostError("TOO_LARGE", "The file has more bytes than may be sent");
      },
    } as unknown as RunnerTransfers;
    const client = new FilesClient({ socketPath: stand.socketPath, turnMaxMs: 1000 });
    const h = files(refusing, client);
    for (let i = 0; i < 20; i++) {
      await expect(h["cloudnet.files.download"]({ service: S, path: wanted, transfer: T })).rejects.toMatchObject({ code: "TOO_LARGE" });
    }
    expect(await h["cloudnet.files.list"]({ service: S, path: "" })).toMatchObject({ truncated: false });
    expect(stand.connections.made).toBeGreaterThanOrEqual(21);
  });

  it("ask nothing of the files helper while the node has no transfer free", async () => {
    const full = new RunnerTransfers({} as never, { max: 0 });
    const h = files(full);
    for (let i = 0; i < 20; i++) {
      await expect(h["cloudnet.files.download"]({ service: S, path: "world", transfer: T })).rejects.toMatchObject({ code: "REFUSED" });
    }
    expect(stand.connections.made).toBe(0);
    expect(full.count).toBe(0);
  });

  it("free their transfer also when the file is larger than may be sent", async () => {
    const through = new RunnerTransfers({} as never, { max: 1 });
    const closed = vi.fn();
    const stream = () => new ReadableStream<Uint8Array>({}, { highWaterMark: 0 });
    for (let i = 0; i < 3; i++) {
      await expect(through.sendOpened(T, async () => ({ stream: stream(), size: 11, close: closed }), { maxBytes: 10 })).rejects.toMatchObject({
        code: "TOO_LARGE",
      });
    }
    expect(closed).toHaveBeenCalledTimes(3);
    expect(through.count).toBe(0);
  });

  it("are told so, and do not wait for good, where every connection to the helper is taken", async () => {
    const client = new FilesClient({ socketPath: stand.socketPath, turnMaxMs: 30 });
    const held = await Promise.all(Array.from({ length: 12 }, () => client.read(S, ["empty"])));
    await expect(client.list(S, [])).rejects.toMatchObject({ code: "HELPER_BUSY" });
    held[0].close();
    held[0].close();
    expect(await client.list(S, [])).toMatchObject({ truncated: false });
    for (const one of held) one.close();
  });
});

describe("turns", () => {
  it("are given in order, pass over who waited no longer, and are ended once", async () => {
    const turns = new Turns(1);
    const first = await turns.take();
    const late = turns.take(10);
    const order: string[] = [];
    const second = turns.take().then((end) => (order.push("second"), end));
    const third = turns.take(60_000).then((end) => (order.push("third"), end!));
    expect(await late).toBeNull();
    first();
    first();
    const end = await second;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(["second"]);
    end();
    (await third)();
    expect(await turns.take(0)).not.toBeNull();
  });
});

describe("the order to download a backup", () => {
  it("sends the archive whole, with its size, and holds it meanwhile", async () => {
    await writeFile(path.join(stand.folder, "a.txt"), "x".repeat(5000));
    const store = new BackupStore(path.join(stand.outside, "backups"));
    await store.assertRoom({ entries: 1, bytes: 1 });
    const { bytes } = await stand.client.pack(S, [], true);
    const made = await store.keep({ backup: ID, service: S, saved: async () => "stopped" }, bytes);
    const h = createBackupHandlers({ backups: { remove: (id: string) => store.remove(id) } as never, store, transfers });
    await h["cloudnet.backups.download"]({ backup: ID, transfer: T });
    expect(sent[0].size).toBe(made.size);
    expect(sha(sent[0].bytes)).toBe(made.sha256);
    expect(ORDER_RESULTS["cloudnet.backups.create"](made)).toEqual(made);
    await h["cloudnet.backups.remove"]({ backup: ID });
    await expect(h["cloudnet.backups.download"]({ backup: ID, transfer: T })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(h["cloudnet.backups.download"]({ backup: "../x", transfer: T })).rejects.toMatchObject({ code: "REFUSED" });
  });

  it("keeps no archive whose source broke off", async () => {
    const store = new BackupStore(path.join(stand.outside, "backups"));
    await store.assertRoom({ entries: 1, bytes: 1 });
    async function* broken(): AsyncGenerator<Uint8Array, Record<string, unknown>> {
      yield* pieces(Buffer.alloc(100));
      throw new Error("the helper went away");
    }
    await expect(store.keep({ backup: ID, service: S, saved: async () => "stopped" }, broken())).rejects.toThrow(/went away/);
    expect(await store.list()).toEqual([]);
  });
});
