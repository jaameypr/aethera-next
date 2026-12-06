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

async function chunk(route: string, user: string, index: number, bytes: number[]) {
  currentUser = user;
  const mod =
    route === "backup"
      ? await import("@/app/api/backups/import/chunk/route")
      : await import("@/app/api/servers/mrpack/chunk/route");
  return mod.POST(
    new NextRequest("http://localhost/chunk", {
      method: "POST",
      headers: { "x-upload-id": ID, "x-chunk-index": String(index) },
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
});
