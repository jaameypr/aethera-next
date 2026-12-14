import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";

// An upload in pieces belongs to the user who sends its first piece. Another
// user who sends a piece under the same id is answered as for an upload that
// was never started, and changes nothing of the first one. (A backup import's
// upload: see backup-import-limit.test.ts.)

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const ALICE = "65f0000000000000000000a1";
const BOB = "65f0000000000000000000b2";
const ID = "cccccccc-0000-0000-0000-000000000001";
let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-upload-owner-"));
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
});

afterAll(async () => {
  delete process.env.AETHERA_BACKUP_DIR;
  delete process.env.AETHERA_DATA_DIR;
  await rm(root, { recursive: true, force: true });
});

async function chunk(route: string, user: string, offset: number | null, bytes: number[] | Uint8Array, id = ID) {
  currentUser = user;
  void route;
  const mod = await import("@/app/api/servers/mrpack/chunk/route");
  // Each upload of these tests is 3 bytes in all.
  const headers: Record<string, string> = { "x-upload-id": id, "x-upload-size": "3" };
  if (offset !== null) headers["x-upload-offset"] = String(offset);
  return mod.POST(
    new NextRequest("http://localhost/chunk", {
      method: "POST",
      headers,
      body: new Uint8Array(bytes),
    }),
    {} as never,
  );
}

describe.each(["mrpack"])("a %s upload in pieces", (route) => {
  it("takes no piece from another user, who is answered as for an unknown upload", async () => {
    expect((await chunk(route, ALICE, 0, [1, 2])).status).toBe(200);

    const answer = await chunk(route, BOB, 1, [9]);
    const unknown = await chunk(route, BOB, 1, [9]);

    expect(answer.status).toBe(404);
    expect(answer.status).toBe(unknown.status);
    const dir = path.join(root, "run", ".mrpack-uploads");
    expect((await readdir(dir)).sort()).toEqual([`upload-${ALICE}-${ID}.json`, `upload-${ALICE}-${ID}.tmp`]);
    expect([...(await readFile(path.join(dir, `upload-${ALICE}-${ID}.tmp`)))]).toEqual([1, 2]);
  });

  it("refuses a piece without an offset, and answers a repeated piece with the size it has", async () => {
    expect((await chunk(route, ALICE, null, [1, 2])).status).toBe(400);
    const first = await chunk(route, ALICE, 0, [1, 2]);
    expect(await first.json()).toEqual({ size: 2 });
    const second = await chunk(route, ALICE, 2, [3]);
    expect(await second.json()).toEqual({ size: 3 });
    const repeated = await chunk(route, ALICE, 2, [3]); // its answer was lost; the browser sends it again
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ code: "UPLOAD_OFFSET", size: 3 });
  });

  it("refuses an upload id in capitals (400): on some file systems it names the same file as the lowercase one", async () => {
    const answer = await chunk(route, ALICE, 0, [1], ID.replace(/c/g, "C").replace(/a/g, "A"));
    expect(answer.status).toBe(400);
    expect((await chunk(route, ALICE, 0, [1], "CCCCCCCC-0000-0000-0000-000000000001")).status).toBe(400);
  });

  it("refuses a piece above 8 MiB before reading it whole (413)", async () => {
    const over = new Uint8Array(8 * 1024 * 1024 + 1);
    const answer = await chunk(route, ALICE, 0, over);
    expect(answer.status).toBe(413);
    // A size to read, and a code of its own: the page cut the piece, the file may well fit.
    expect(await answer.json()).toEqual({ error: "A piece may be at most 8 MiB", code: "PIECE_TOO_LARGE" });
  });

  it("refuses a streamed piece above 8 MiB without a content-length (413)", async () => {
    currentUser = ALICE;
    const { readPiece } = await import("@/lib/api/upload-pieces");
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1024 * 1024;
        controller.enqueue(new Uint8Array(1024 * 1024));
        if (pulled > 64 * 1024 * 1024) controller.close();
      },
    });
    const req = new Request("http://localhost/chunk", { method: "POST", body, duplex: "half" } as RequestInit);
    req.headers.delete("content-length");
    await expect(readPiece(req)).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect(pulled).toBeLessThan(32 * 1024 * 1024);
  });
});

describe("readPiece", () => {
  function streamed(parts: Uint8Array[], headers: Record<string, string> = {}) {
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < parts.length) controller.enqueue(parts[i++]);
        else controller.close();
      },
    });
    const req = new Request("http://localhost/chunk", { method: "POST", body, duplex: "half", headers } as RequestInit);
    req.headers.delete("content-length");
    for (const [k, v] of Object.entries(headers)) req.headers.set(k, v);
    return req;
  }

  it("returns the exact bytes of a body streamed as 100,000 one-byte chunks", async () => {
    const { readPiece } = await import("@/lib/api/upload-pieces");
    const parts = Array.from({ length: 100_000 }, (_, i) => new Uint8Array([i % 251]));
    const piece = await readPiece(streamed(parts));
    expect(piece.byteLength).toBe(100_000);
    expect(piece.every((b, i) => b === i % 251)).toBe(true);
  });

  it("returns the exact bytes when more arrives than content-length declared", async () => {
    const { readPiece } = await import("@/lib/api/upload-pieces");
    const piece = await readPiece(streamed([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7])], { "content-length": "3" }));
    expect([...piece]).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("returns fewer bytes than declared as they are", async () => {
    const { readPiece } = await import("@/lib/api/upload-pieces");
    const piece = await readPiece(streamed([new Uint8Array([1, 2])], { "content-length": "10" }));
    expect([...piece]).toEqual([1, 2]);
  });
});
