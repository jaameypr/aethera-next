import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";

// An upload in pieces belongs to the user who sends its first piece. Another
// user who sends a piece under the same id is answered as for an upload that
// was never started, and changes nothing of the first one.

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

async function chunk(route: string, user: string, offset: number | null, bytes: number[] | Uint8Array) {
  currentUser = user;
  const mod =
    route === "backup"
      ? await import("@/app/api/backups/import/chunk/route")
      : await import("@/app/api/servers/mrpack/chunk/route");
  const headers: Record<string, string> = { "x-upload-id": ID };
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

describe.each(["backup", "mrpack"])("a %s upload in pieces", (route) => {
  it("takes no piece from another user, who is answered as for an unknown upload", async () => {
    expect((await chunk(route, ALICE, 0, [1, 2])).status).toBe(200);

    const answer = await chunk(route, BOB, 1, [9]);
    const unknown = await chunk(route, BOB, 1, [9]);

    expect(answer.status).toBe(404);
    expect(answer.status).toBe(unknown.status);
    const dir = route === "backup" ? path.join(root, "backup", "imports") : path.join(root, "run", ".mrpack-uploads");
    const files = await readdir(dir);
    expect(files).toEqual([`upload-${ALICE}-${ID}.tmp`]);
    expect([...(await readFile(path.join(dir, files[0])))]).toEqual([1, 2]);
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

  it("refuses a piece above 8 MiB before reading it whole (413)", async () => {
    const over = new Uint8Array(8 * 1024 * 1024 + 1);
    const answer = await chunk(route, ALICE, 0, over);
    expect(answer.status).toBe(413);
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
