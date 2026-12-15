import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Writable, type Duplex } from "node:stream";
import { answerPing, followLines, Frames, type Following } from "@/host/cloudnet/live-log";
import { RestRelay } from "@/host/cloudnet/rest";
import { CONTROL_PAIRS } from "@/host/cloudnet/backups/control";

// A service's console over CloudNet's WebSocket: what comes is what a plugin
// prints, so a line of any size, and frames that are none, must not harm.

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A frame as a server sends one: not masked. */
function frame(opcode: number, payload: string | Buffer): Buffer {
  const bytes = Buffer.from(payload as string);
  const head = [0x80 | opcode];
  if (bytes.byteLength < 126) return Buffer.concat([Buffer.from([...head, bytes.byteLength]), bytes]);
  if (bytes.byteLength < 65536) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.byteLength);
    return Buffer.concat([Buffer.from([...head, 126]), length, bytes]);
  }
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.byteLength));
  return Buffer.concat([Buffer.from([...head, 127]), length, bytes]);
}

/** CloudNet's end: `on` gets each upgraded connection. */
async function server(on: (socket: Duplex, req: http.IncomingMessage) => void, upgrades = true): Promise<string> {
  const s = http.createServer((req, res) => {
    if (req.url === "/api/v3/auth") {
      res.end(JSON.stringify({ accessToken: { token: "t.o.k", expiresIn: 60_000 } }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  if (upgrades) {
    s.on("upgrade", (req, socket) => {
      socket.on("error", () => {});
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      on(socket, req);
    });
  }
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    s.close();
    s.closeAllConnections();
  });
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const until = async (what: () => boolean) => {
  for (let i = 0; i < 400 && !what(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(what()).toBe(true);
};

describe("a service's lines", () => {
  it("come as they are written, with the runner's token, and its pings are answered", async () => {
    let asked: http.IncomingMessage | undefined;
    let from = Buffer.alloc(0);
    const base = await server((socket, req) => {
      asked = req;
      socket.on("data", (d: Buffer) => (from = Buffer.concat([from, d])));
      socket.write(Buffer.concat([frame(1, "eins"), frame(9, "ping"), frame(1, "zwei äöü"), frame(1, "x".repeat(300))]));
    });
    const relay = new RestRelay({ baseUrl: base, credentials: async () => ({ user: "u", password: "p" }), allowed: CONTROL_PAIRS });
    const lines: string[] = [];
    const following = (await relay.follow("/api/v3/service/Survival-1/liveLog", (line) => lines.push(line))) as Following;
    await until(() => lines.length === 3);
    expect(lines).toEqual(["eins", "zwei äöü", "x".repeat(300)]);
    expect(asked?.headers.authorization).toBe("Bearer t.o.k");
    await until(() => from.byteLength >= 10);
    // A pong, masked as a client's frames are, with the ping's own bytes.
    expect(from[0]).toBe(0x8a);
    expect(from[1]).toBe(0x84);
    const mask = from.subarray(2, 6);
    expect(Buffer.from(from.subarray(6, 10).map((byte, i) => byte ^ mask[i])).toString()).toBe("ping");
    expect(following.ended).toBe(false);
    following.close();
    expect(following.ended).toBe(true);
  });

  it("have their pings answered only while the other end takes the answers", () => {
    const taken: Buffer[] = [];
    const reads = new Writable({ write: (chunk: Buffer, _e, done) => (taken.push(chunk), done()) });
    answerPing(reads, Buffer.from("a"));
    answerPing(reads, Buffer.alloc(126));
    expect(taken).toHaveLength(1);
    const deaf = new Writable({ write: () => {} });
    for (let i = 0; i < 10_000; i++) answerPing(deaf, Buffer.alloc(125));
    expect(deaf.writableLength).toBeLessThan(20_000);
  });

  it("are followed only where the runner may ask", async () => {
    const relay = new RestRelay({ baseUrl: "http://127.0.0.1:1", credentials: async () => ({ user: "u", password: "p" }) });
    await expect(relay.follow("/api/v3/service/Survival-1/liveLog", () => {})).rejects.toMatchObject({ code: "PATH_REFUSED" });
  });

  it("are none where CloudNet opens no WebSocket, or is not there", async () => {
    const base = await server(() => {}, false);
    expect(await followLines(`${base}/api/v3/service/Nope-1/liveLog`, "Bearer x", () => {})).toBeNull();
    expect(await followLines("http://127.0.0.1:1/", "Bearer x", () => {})).toBeNull();
  });

  it("end when CloudNet ends them, says goodbye or sends something else", async () => {
    for (const last of [null, frame(8, Buffer.from([3, 232])), Buffer.from([0xf1, 0x00]), Buffer.from([0x81, 0x80, 0, 0, 0, 0])]) {
      const base = await server((socket) => (last ? socket.write(last) : socket.destroy()));
      const following = await followLines(`${base}/`, "Bearer x", () => {});
      await until(() => following!.ended);
    }
  });
});

describe("the frames", () => {
  it("are read the same in whatever pieces they come, and a line too long is passed over", () => {
    const seen: [number, string][] = [];
    const frames = new Frames((opcode, payload) => seen.push([opcode, payload.toString()]));
    const all = Buffer.concat([frame(1, "a"), frame(1, "x".repeat(70_000)), frame(1, "y".repeat(20_000)), frame(1, "b"), frame(9, "")]);
    for (let at = 0; at < all.byteLength; at += 7) expect(frames.add(all.subarray(at, at + 7))).toBe(true);
    expect(seen).toEqual([
      [1, "a"],
      [1, "b"],
      [9, ""],
    ]);
  });

  it("hold no more than a line, however much one announces", () => {
    const frames = new Frames(() => {});
    const head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(2 ** 50), 2);
    frames.add(head);
    for (let i = 0; i < 100; i++) frames.add(Buffer.alloc(1024 * 1024));
    expect((frames as unknown as { held: Buffer }).held.byteLength).toBe(0);
    head.writeBigUInt64BE(BigInt("9223372036854775808"), 2);
    expect(new Frames(() => {}).add(head)).toBe(false);
  });
});
