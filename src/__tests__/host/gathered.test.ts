import { describe, it, expect, vi } from "vitest";
import { randomBytes } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import v8 from "node:v8";
import vm from "node:vm";
import { FilesClient } from "@/host/cloudnet/files/client";
import { Incoming, line } from "@/host/cloudnet/files/frames";
import { Gathered } from "@/host/cloudnet/gathered";
import { RestRelay } from "@/host/cloudnet/rest";

// What comes in pieces from an end a plugin may have taken over: the sender
// says how small they are, and a buffer for each of a few hundred thousand
// is more than the bytes in them by far.

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
/** What is in use now, in MiB, without what could be given back. */
function inUse(): number {
  gc();
  const { heapUsed, external } = process.memoryUsage();
  return (heapUsed + external) / 1024 / 1024;
}
const MANY = 300_000;
/** As a list of them, 300,000 buffers are more than 30 MiB. */
const LITTLE = 8;

describe("bytes in pieces", () => {
  it("are one buffer, and no more than the limit of them", () => {
    const got = new Gathered(10);
    expect(got.add(Buffer.from("abcd"))).toBe(true);
    expect(got.add(Buffer.from("efghijk"))).toBe(false);
    expect(got.add(Buffer.alloc(0))).toBe(true);
    expect(got.add(Buffer.from("efghij"))).toBe(true);
    expect(got.add(Buffer.from("k"))).toBe(false);
    expect(got.bytes().toString()).toBe("abcdefghij");
    expect(new Gathered(0).bytes()).toHaveLength(0);
  });

  it("are copied into a larger one seldom, however many pieces there are", () => {
    const larger = vi.spyOn(Buffer, "allocUnsafe");
    try {
      const got = new Gathered(1024 * 1024);
      for (let i = 0; i < 100_000; i++) got.add(Uint8Array.of(i % 256));
      expect(got.bytes()).toHaveLength(100_000);
      expect(got.bytes()[99_999]).toBe(99_999 % 256);
      expect(larger.mock.calls.length).toBeLessThan(10);
    } finally {
      larger.mockRestore();
    }
  });
});

describe("one byte at a time", () => {
  it("a line of the files helper works, and takes little more than it is long", async () => {
    const before = inUse();
    let most = 0;
    async function* bytes() {
      for (let i = 0; i < MANY; i++) {
        yield Buffer.from("x");
        // As a socket does: Node's own stream keeps what it read until then.
        if (i % 1000 === 0) await new Promise(setImmediate);
      }
      await new Promise(setImmediate);
      most = inUse() - before;
      yield Buffer.from("\nrest\n");
    }
    const incoming = new Incoming(Readable.from(bytes()), 60_000);
    expect(await incoming.line(MANY)).toBe("x".repeat(MANY));
    expect(most).toBeLessThan(LITTLE);
    expect(await incoming.line(4)).toBe("rest");
  });

  it("a text read through the files helper does too", async () => {
    const socketPath =
      process.platform === "win32" ? `\\\\.\\pipe\\aethera-bytes-${randomBytes(6).toString("hex")}` : path.join(os.tmpdir(), `aethera-${randomBytes(6).toString("hex")}`);
    const frames = Buffer.alloc(5 * MANY);
    for (let i = 0; i < MANY; i++) frames.set([0, 0, 0, 1, 0x78], 5 * i);
    const client = new FilesClient({ socketPath });
    let before = 0;
    let most = 0;
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        socket.write(line({ ok: true }));
        socket.write(frames, () =>
          setTimeout(() => {
            most = inUse() - before;
            socket.end(Buffer.concat([Buffer.alloc(4), Buffer.from(line({ ok: true }))]));
          }, 300),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      before = inUse();
      expect((await client.readText("Lobby-1", ["a"])).toString()).toBe("x".repeat(MANY));
      expect(most).toBeLessThan(LITTLE);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("an answer of CloudNet's does too, with fields left out of it and without", async () => {
    for (const asked of ["/api/v3/node", "/api/v3/service"]) {
      let before = 0;
      let most = 0;
      const text = `{"a":"${"x".repeat(MANY)}"}`;
      const fetcher = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/auth")) return new Response(JSON.stringify({ accessToken: { token: "tok", expiresIn: 3_600_000 } }));
        let at = 0;
        before = inUse();
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at === text.length) {
                most = inUse() - before;
                return controller.close();
              }
              controller.enqueue(Uint8Array.of(text.charCodeAt(at++)));
            },
          }),
        );
      }) as typeof fetch;
      const relay = new RestRelay({ baseUrl: "http://127.0.0.1:1", credentials: async () => ({ user: "u", password: "p" }), fetch: fetcher });
      expect((await relay.call({ method: "GET", path: asked, query: {} })).body).toBe(text);
      expect(most, asked).toBeLessThan(LITTLE);
    }
  });
});

describe("a line that never ends", () => {
  it("is given up once its time is over, though a byte comes now and then", async () => {
    const slow = new PassThrough();
    const drip = setInterval(() => slow.write("x"), 10);
    try {
      const start = performance.now();
      await expect(new Incoming(slow, 60_000).line(1_000_000, 150)).rejects.toThrow("No whole line came within");
      expect(performance.now() - start).toBeLessThan(5_000);
    } finally {
      clearInterval(drip);
    }
  });

  it("is given up as well where what came is always more than was read", async () => {
    async function* fast() {
      for (;;) yield Buffer.from("x");
    }
    await expect(new Incoming(Readable.from(fast()), 60_000).line(1_000_000_000, 100)).rejects.toThrow("No whole line came within");
  });
});
