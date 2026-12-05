import { describe, it, expect } from "vitest";
import { Readable } from "node:stream";
import { nodeStreamToWeb } from "@/host/local/files";

// A download is handed to the client as a web stream. A client that reads
// slowly must not make the host hold the whole file in memory: the file is
// read only as fast as the client takes it.

const CHUNK = 64 * 1024;
const TOTAL = 64 * 1024 * 1024;

function source() {
  let produced = 0;
  const stream = new Readable({
    read() {
      if (produced >= TOTAL) {
        this.push(null);
        return;
      }
      produced += CHUNK;
      this.push(Buffer.alloc(CHUNK));
    },
  });
  return { stream, produced: () => produced };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

describe("a download as a web stream", () => {
  it("reads no further ahead than a few megabytes while nobody reads", async () => {
    const s = source();

    const web = nodeStreamToWeb(s.stream);
    await settle();

    expect(s.produced()).toBeLessThanOrEqual(4 * 1024 * 1024);
    await web.cancel();
  });

  it("goes on as the reader takes it, to the end", async () => {
    const s = source();
    const reader = nodeStreamToWeb(s.stream).getReader();

    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }

    expect(received).toBe(TOTAL);
  });

  it("passes an error of the source on to the reader", async () => {
    const failing = new Readable({
      read() {
        this.destroy(new Error("EIO: i/o error, read"));
      },
    });
    const reader = nodeStreamToWeb(failing).getReader();

    await expect(reader.read()).rejects.toThrow("EIO");
  });

  it("stops reading the source when the reader gives up", async () => {
    const s = source();
    const reader = nodeStreamToWeb(s.stream).getReader();
    await reader.read();

    await reader.cancel();

    expect(s.stream.destroyed).toBe(true);
  });
});
