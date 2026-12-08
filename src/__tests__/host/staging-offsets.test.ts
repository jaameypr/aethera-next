import { describe, it, expect, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { appendAt, openAppendQueues, UploadOffsetError } from "@/host/local/staging";

// A piece is added only where the file stands: a piece that is sent again or
// one that skips ahead is refused and tells the size the file has.

const MAX = 100;
const bytes = (n: number, v = 1) => new Uint8Array(n).fill(v);
let dir: string;
let f: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aethera-staging-offsets-"));
  f = path.join(dir, "upload.tmp");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return undefined;
}

describe("appendAt", () => {
  it("appends a piece only where the file stands", async () => {
    expect(await appendAt(f, 0, bytes(5), MAX)).toBe(5);
    expect(await appendAt(f, 5, bytes(3), MAX)).toBe(8);
    await expect(appendAt(f, 5, bytes(3), MAX)).rejects.toMatchObject({ size: 8 }); // repeated
    await expect(appendAt(f, 20, bytes(3), MAX)).rejects.toMatchObject({ size: 8 }); // skipped
    await expect(appendAt(f, 5, bytes(3), MAX)).rejects.toBeInstanceOf(UploadOffsetError);
    expect((await readFile(f)).length).toBe(8);
  });

  it("starts the file anew at offset 0", async () => {
    await appendAt(f, 0, bytes(5), MAX);
    await appendAt(f, 5, bytes(3), MAX);
    expect(await appendAt(f, 0, bytes(2, 7), MAX)).toBe(2);
    expect([...(await readFile(f))]).toEqual([7, 7]);
  });

  it("refuses a piece after the first for an upload that is not there (NOT_FOUND)", async () => {
    expect(await codeOf(appendAt(f, 5, bytes(1), MAX))).toBe("NOT_FOUND");
  });

  it("refuses and removes an upload that would grow beyond max (TOO_LARGE)", async () => {
    await appendAt(f, 0, bytes(60), MAX);
    expect(await codeOf(appendAt(f, 60, bytes(60), MAX))).toBe("TOO_LARGE");
    await expect(stat(f)).rejects.toThrow();
    expect(await codeOf(appendAt(f, 0, bytes(101), MAX))).toBe("TOO_LARGE");
  });

  it("refuses an offset that is no whole number from 0 (INVALID_NAME)", async () => {
    for (const offset of [-1, 1.5, NaN]) {
      expect(await codeOf(appendAt(f, offset, bytes(1), MAX))).toBe("INVALID_NAME");
    }
  });

  it("runs two pieces for the same offset one after the other; the second is told the new size", async () => {
    await appendAt(f, 0, bytes(5), MAX);
    const results = await Promise.allSettled([appendAt(f, 5, bytes(4, 2), MAX), appendAt(f, 5, bytes(4, 3), MAX)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(UploadOffsetError);
    expect(refused[0].reason.size).toBe(9);
    expect((await readFile(f)).length).toBe(9);
  });

  it("keeps no entry for a file once its pieces are done", async () => {
    await appendAt(f, 0, bytes(2), MAX);
    await appendAt(f, 9, bytes(2), MAX).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(openAppendQueues()).toBe(0);
  });
});
