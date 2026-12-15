import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { HostError } from "@/host/errors";
import { receiveMargin } from "@/host/limits";
import { BULK_DOWNLOAD_MAX_MS, BULK_ORDERS_MAX, BULK_PART_BYTES, CloudnetBulk } from "@/host/cloudnet/bulk";
import { RestRelay } from "@/host/cloudnet/rest";
import { TEMPLATE_LIST_MAX_BYTES } from "@/host/protocol/cloudnet";

// The files of templates between the panel and a stand-in for CloudNet's
// REST API: kept on the node first, one transfer at CloudNet at a time, no
// request over its body limit, nothing left behind.

const T = "/api/v3/template/local/Lobby/default";
const transfer = "t".repeat(22);
const MIB = 1024 * 1024;

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  bytes: Buffer;
  headers: http.IncomingHttpHeaders;
}

let server: http.Server;
let base: string;
let folder: string;
let seen: Seen[];
let open: number;
let mostOpen: number;
let answer: (req: Seen, res: http.ServerResponse) => void | Promise<void>;
let freeBytes: (dir: string) => number;
/** What the panel got, by the runner's send. */
let sent: { id: string; bytes: Buffer; size?: number; maxBytes: number }[];

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "aethera-bulk-"));
  seen = [];
  sent = [];
  open = 0;
  mostOpen = 0;
  freeBytes = () => 100 * 1024 * MIB;
  answer = (_req, res) => void res.writeHead(204).end();
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/api/v3/auth") {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ accessToken: { token: "tok", expiresIn: 43_199_981 } }));
      }
      const url = new URL(req.url ?? "", "http://x");
      const one = { method: req.method ?? "", path: url.pathname, query: Object.fromEntries(url.searchParams), bytes: Buffer.concat(chunks), headers: req.headers };
      seen.push(one);
      mostOpen = Math.max(mostOpen, ++open);
      res.on("close", () => open--);
      void answer(one, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(folder, { recursive: true, force: true });
});

function streamOf(bytes: Uint8Array, options: { chunk?: number; fail?: Error } = {}): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.byteLength) {
        if (options.fail) c.error(options.fail);
        else c.close();
        return;
      }
      const part = bytes.subarray(at, at + (options.chunk ?? 8 * MIB));
      at += part.byteLength;
      c.enqueue(part);
    },
  });
}

function bulk(source: ReadableStream<Uint8Array> = streamOf(new Uint8Array(0)), o: { downloadMaxMs?: number } = {}) {
  return new CloudnetBulk({
    relay: new RestRelay({ baseUrl: base, credentials: async () => ({ user: "u", password: "p" }) }),
    transfers: {
      receive: () => ({ stream: source, done: Promise.resolve({ bytes: 0, sha256: "" }), abort: () => {} }),
      send: async (id, stream, options) => {
        const parts: Uint8Array[] = [];
        for (const reader = stream.getReader(); ; ) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
        }
        const bytes = Buffer.concat(parts);
        sent.push({ id, bytes, ...options });
        return { bytes: bytes.byteLength, sha256: "" };
      },
    },
    folder,
    cloudnetDir: "/opt/cloudnet",
    free: async (dir) => freeBytes(dir),
    ...o,
  });
}

const up = (size: number) => ({ path: `${T}/file/create`, query: { path: "plugins/x.jar" }, transfer, size });
const pattern = (size: number) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 12)) & 255));

describe("a file for a template", () => {
  it("goes in one request when it is small, an empty one too", async () => {
    await bulk(streamOf(Buffer.from("motd=hi"))).upload(up(7));
    await bulk(streamOf(new Uint8Array(0))).upload(up(0));
    expect(seen.map((s) => [s.method, s.path, s.query, s.bytes.toString()])).toEqual([
      ["POST", `${T}/file/create`, { path: "plugins/x.jar" }, "motd=hi"],
      ["POST", `${T}/file/create`, { path: "plugins/x.jar" }, ""],
    ]);
    expect(seen[0].headers["content-type"]).toBe("application/octet-stream");
    expect(seen[0].headers.authorization).toBe("Bearer tok");
  });

  it("goes in parts CloudNet takes when it is large, in order, and leaves nothing behind", async () => {
    const bytes = pattern(2 * BULK_PART_BYTES + 5);
    await bulk(streamOf(bytes)).upload(up(bytes.byteLength));
    // In the end its size is looked at.
    expect(seen.map((s) => s.path)).toEqual([`${T}/file/create`, `${T}/file/append`, `${T}/file/append`, `${T}/file/info`]);
    for (const s of seen) expect(s.bytes.byteLength).toBeLessThan(5 * MIB);
    expect(Buffer.concat(seen.map((s) => s.bytes)).equals(bytes)).toBe(true);
    expect(await readdir(folder)).toEqual([]);
  });

  it("never reaches CloudNet when the panel did not send all of it", async () => {
    const bytes = pattern(BULK_PART_BYTES + 5);
    await expect(bulk(streamOf(bytes, { fail: new Error("cut") })).upload(up(bytes.byteLength + 1))).rejects.toThrow("cut");
    expect(seen).toEqual([]);
    expect(await readdir(folder)).toEqual([]);
  });

  it("is removed again when CloudNet stops in the middle", async () => {
    answer = (req, res) => void res.writeHead(req.path.endsWith("/append") ? 500 : 204).end();
    const bytes = pattern(BULK_PART_BYTES + 5);
    await expect(bulk(streamOf(bytes)).upload(up(bytes.byteLength))).rejects.toMatchObject({ code: "FILE_CUT_OFF", message: expect.stringContaining("was removed") });
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: `${T}/file`, query: { path: "plugins/x.jar" } });
  });

  it.each([
    ["shorter", 200, 5 * MIB - 1, true],
    ["longer, as something else appended to it", 200, 6 * MIB, true],
    ["gone", 404, 0, true],
    ["of the size that was sent", 200, 5 * MIB, false],
    ["not told, though every part was taken", 500, 0, false],
  ])("is looked at once it is written in parts: one that is %s", async (_what, status, size, cut) => {
    answer = (req, res) => {
      if (!req.path.endsWith("/file/info")) return void res.writeHead(204).end();
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ path: "a.jar", size }));
    };
    const done = bulk(streamOf(new Uint8Array(5 * MIB))).upload({ path: `${T}/file/create`, query: { path: "a.jar" }, transfer, size: 5 * MIB });
    if (cut) await expect(done).rejects.toMatchObject({ code: "FILE_CUT_OFF" });
    else await done;
    expect(seen.some((r) => r.method === "DELETE" && r.path === `${T}/file` && r.query.path === "a.jar")).toBe(cut);
  });

  it("says so when the part could not be removed", async () => {
    answer = (req, res) => void res.writeHead(req.path.endsWith("/create") ? 204 : 500).end();
    const bytes = pattern(BULK_PART_BYTES + 5);
    await expect(bulk(streamOf(bytes)).upload(up(bytes.byteLength))).rejects.toMatchObject({ code: "FILE_CUT_OFF", message: expect.stringContaining("may still be there") });
  });

  it("is not written where the disk has no room for it, and not fetched where the node has none", async () => {
    const bytes = pattern(BULK_PART_BYTES + 5);
    freeBytes = (dir) => (dir === "/opt/cloudnet" ? bytes.byteLength + receiveMargin(bytes.byteLength) - 1 : 100 * 1024 * MIB);
    await expect(bulk(streamOf(bytes)).upload(up(bytes.byteLength))).rejects.toMatchObject({ code: "NO_DISK_ROOM" });
    freeBytes = (dir) => (dir === folder ? 0 : 100 * 1024 * MIB);
    await expect(bulk(streamOf(bytes)).upload(up(bytes.byteLength))).rejects.toMatchObject({ code: "NO_DISK_ROOM" });
    expect(seen).toEqual([]);
  });
});

describe("a file, a zip or the list of a template", () => {
  const down = (rest: string, query: Record<string, string> = {}) => ({ path: `${T}/${rest}`, query, transfer });

  it("goes to the panel as CloudNet gave it, with its size", async () => {
    const bytes = pattern(3 * BULK_PART_BYTES + 1);
    answer = (_req, res) => void res.writeHead(200, { "content-type": "application/zip" }).end(bytes);
    await bulk().download(down("download"));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: transfer, size: bytes.byteLength });
    expect(sent[0].bytes.equals(bytes)).toBe(true);
    expect(seen[0].headers["accept-encoding"]).toBe("identity");
    expect(await readdir(folder)).toEqual([]);
  });

  it("may be empty", async () => {
    answer = (_req, res) => void res.writeHead(200).end();
    await bulk().download(down("file/download", { path: "empty" }));
    expect(sent[0]).toMatchObject({ size: 0 });
  });

  it("is NOT_FOUND where CloudNet has none, and no redirect is followed", async () => {
    answer = (_req, res) => void res.writeHead(404).end("{}");
    await expect(bulk().download(down("download"))).rejects.toMatchObject({ code: "NOT_FOUND" });
    answer = (_req, res) => void res.writeHead(302, { location: `${base}/api/v3/node/config` }).end();
    await expect(bulk().download(down("download"))).rejects.toThrow("HTTP 302");
    expect(seen).toHaveLength(2);
    expect(sent).toEqual([]);
  });

  it("is not sent when CloudNet breaks off, or it is larger than it may be", async () => {
    answer = (_req, res) => {
      res.writeHead(200);
      res.write("half", () => res.destroy());
    };
    await expect(bulk().download(down("download"))).rejects.toMatchObject({ code: "CLOUDNET_UNREACHABLE" });
    answer = (_req, res) => void res.writeHead(200).end(Buffer.alloc(TEMPLATE_LIST_MAX_BYTES + 1));
    await expect(bulk().download(down("directory/list", { deep: "true" }))).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(sent).toEqual([]);
    expect(await readdir(folder)).toEqual([]);
  });

  it("stops while it arrives when the node's disk fills up", async () => {
    freeBytes = () => 0;
    answer = (_req, res) => void res.writeHead(200).end(pattern(BULK_PART_BYTES + 1));
    await expect(bulk().download(down("download"))).rejects.toMatchObject({ code: "NO_DISK_ROOM" });
    expect(await readdir(folder)).toEqual([]);
  });

  it("ends within its time, before the panel gives up on the transfer", async () => {
    expect(BULK_DOWNLOAD_MAX_MS).toBeLessThan(2 * 60_000);
    answer = () => {};
    await expect(bulk(undefined, { downloadMaxMs: 50 }).download(down("download"))).rejects.toMatchObject({ code: "CLOUDNET_UNREACHABLE" });
  });

  it("takes its turn: CloudNet has one transfer at a time, and the next goes on after one that failed", async () => {
    const b = bulk();
    let n = 0;
    answer = async (_req, res) => {
      const mine = n++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      res.writeHead(mine === 1 ? 500 : 200).end(String(mine));
    };
    const all = await Promise.allSettled([b.download(down("download")), b.download(down("download")), b.download(down("download"))]);
    expect(all.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(mostOpen).toBe(1);
    expect(sent.map((s) => s.bytes.toString())).toEqual(["0", "2"]);
  });

  it("is refused when its turn does not come in time, or too many wait", async () => {
    const b = bulk(undefined, { downloadMaxMs: 200 });
    answer = () => {};
    const waiting = Array.from({ length: BULK_ORDERS_MAX }, () => b.download(down("download")).catch((err: HostError) => err.code));
    await expect(b.download(down("download"))).rejects.toMatchObject({ code: "REFUSED" });
    const codes = await Promise.all(waiting);
    expect(codes[0]).toBe("CLOUDNET_UNREACHABLE");
    // Their times run out together: the turn may still come in that moment.
    for (const code of codes.slice(1)) expect(["REFUSED", "CLOUDNET_UNREACHABLE"]).toContain(code);
    expect(sent).toEqual([]);
    // All of them are done with: there is room again.
    answer = (_req, res) => void res.writeHead(200).end("x");
    await b.download(down("download"));
    expect(sent).toHaveLength(1);
  });
});

describe("the runner's folder for transfers", () => {
  it("is emptied at the start", async () => {
    await writeFile(path.join(folder, "left"), "x");
    await bulk().clear();
    expect(await readdir(folder)).toEqual([]);
  });
});
