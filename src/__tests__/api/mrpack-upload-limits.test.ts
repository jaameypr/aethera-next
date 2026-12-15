import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";

// A modpack upload (.mrpack, for a new server) is an upload in pieces like
// any other: a user has at most 3 open, the first piece declares the size
// and the disk must have room for it, no piece takes it past that size, and
// it is read and kept for its server only once all of it has arrived.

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
let root: string;
let packDir: string;

type Handler = (req: NextRequest, params: never) => Promise<Response>;
let chunkRoute: { POST: Handler };
let processRoute: { POST: Handler };
let keptRoute: { DELETE: (req: NextRequest, params: { uploadId: string }) => Promise<Response> };
let packs: typeof import("@/lib/services/pack-uploads.service");

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-mrpack-limits-"));
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backup");
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  packDir = path.join(root, "run", ".mrpack-uploads");
  chunkRoute = (await import("@/app/api/servers/mrpack/chunk/route")) as never;
  processRoute = (await import("@/app/api/servers/mrpack/process/route")) as never;
  keptRoute = (await import("@/app/api/servers/mrpack/[uploadId]/route")) as never;
  packs = await import("@/lib/services/pack-uploads.service");
});

afterAll(async () => {
  delete process.env.AETHERA_BACKUP_DIR;
  delete process.env.AETHERA_DATA_DIR;
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await vi.waitFor(() => expect(packs.openPackTurns()).toBe(0));
  // The tests use the same upload ids again; a browser never does (see upload-tombstones).
  await (await import("@/lib/services/upload-tombstones")).forgetAllCancels();
  await rm(packDir, { recursive: true, force: true });
});

const id = (n: number) => `dddddddd-0000-0000-0000-${String(n).padStart(12, "0")}`;

async function piece(user: string, uploadId: string, offset: number, declared: number | null, body: Uint8Array) {
  currentUser = user;
  const headers: Record<string, string> = { "x-upload-id": uploadId, "x-upload-offset": String(offset) };
  if (declared !== null) headers["x-upload-size"] = String(declared);
  return chunkRoute.POST(
    new NextRequest("http://localhost/api/servers/mrpack/chunk", { method: "POST", headers, body: new Uint8Array(body) }),
    {} as never,
  );
}

async function discard(user: string, uploadId: string) {
  currentUser = user;
  return keptRoute.DELETE(
    new NextRequest(`http://localhost/api/servers/mrpack/${uploadId}`, { method: "DELETE" }),
    { uploadId },
  );
}

/** Keeps a pack for `user` under `n`, kept `ago` ms ago. */
async function kept(user: string, n: number, ago: number) {
  const pack = await mrpack({ "modrinth.index.json": INDEX });
  expect((await piece(user, id(n), 0, pack.byteLength, pack)).status).toBe(200);
  expect((await finish(user, id(n))).status).toBe(200);
  const at = new Date(Date.now() - ago);
  await utimes(path.join(packDir, `pack-${user}-${id(n)}.mrpack`), at, at);
}

const keptNow = async () => (await readdir(packDir)).filter((name) => name.startsWith("pack-")).sort();

async function finish(user: string, uploadId: string) {
  currentUser = user;
  return processRoute.POST(
    new NextRequest("http://localhost/api/servers/mrpack/process", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uploadId }),
    }),
    {} as never,
  );
}

/** An .mrpack (a zip) with these entries. */
async function mrpack(entries: Record<string, string>): Promise<Uint8Array> {
  const archiver = (await import("archiver")).default;
  const archive = archiver("zip");
  const chunks: Buffer[] = [];
  archive.on("data", (chunk: Buffer) => chunks.push(chunk));
  for (const [name, content] of Object.entries(entries)) archive.append(content, { name });
  await archive.finalize();
  return new Uint8Array(Buffer.concat(chunks));
}

const INDEX = JSON.stringify({
  formatVersion: 1,
  game: "minecraft",
  versionId: "1.0.0",
  name: "Pack",
  files: [],
  dependencies: { minecraft: "1.21.1", fabric: "0.16.0" },
});

describe("a modpack upload", () => {
  it("is one of at most three a user has open: a fourth is refused, another user's are theirs", async () => {
    for (const n of [1, 2, 3]) expect((await piece(ALICE, id(n), 0, 10, new Uint8Array(1))).status).toBe(200);

    const fourth = await piece(ALICE, id(4), 0, 10, new Uint8Array(1));

    expect(fourth.status).toBe(429);
    expect((await fourth.json()).code).toBe("UPLOADS_OPEN");
    expect((await readdir(packDir)).some((name) => name.includes(id(4)))).toBe(false);
    expect((await piece(BOB, id(4), 0, 10, new Uint8Array(1))).status).toBe(200);
    // One that is open goes on.
    expect((await piece(ALICE, id(1), 1, 10, new Uint8Array(1))).status).toBe(200);
  });

  it("declares its size with its first piece, and never grows past it", async () => {
    expect((await piece(ALICE, id(1), 0, null, new Uint8Array(1))).status).toBe(400);
    expect((await piece(ALICE, id(1), 0, 4, new Uint8Array(3))).status).toBe(200);

    const past = await piece(ALICE, id(1), 3, 4, new Uint8Array(2));
    expect(past.status).toBe(413);
    expect((await past.json()).code).toBe("TOO_LARGE");
    // Another size is refused, at the start or later.
    expect((await piece(ALICE, id(1), 3, 100, new Uint8Array(1))).status).toBe(400);
    expect((await piece(ALICE, id(1), 0, 100, new Uint8Array(1))).status).toBe(400);
    expect((await piece(ALICE, id(1), 3, 4, new Uint8Array(1))).status).toBe(200);
  });

  it("is refused before it is stored when the disk has not room for the size it declares", async () => {
    process.env.AETHERA_MAX_UPLOAD_BYTES = String(2 ** 52);
    try {
      const answer = await piece(ALICE, id(1), 0, 2 ** 51, new Uint8Array(1));

      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect((await answer.json()).error).toMatch(/^Not enough free space/);
      expect(await readdir(packDir).catch(() => [])).toEqual([]);
    } finally {
      delete process.env.AETHERA_MAX_UPLOAD_BYTES;
    }
  });

  it("is read only once all of it has arrived, then kept for its server, and holds its place until it is taken", async () => {
    const pack = await mrpack({ "modrinth.index.json": INDEX });
    const half = Math.floor(pack.byteLength / 2);
    expect((await piece(ALICE, id(1), 0, pack.byteLength, pack.subarray(0, half))).status).toBe(200);

    expect((await finish(ALICE, id(1))).status).toBe(409);

    expect((await piece(ALICE, id(1), half, pack.byteLength, pack.subarray(half))).status).toBe(200);
    // Another user does not find it.
    expect((await finish(BOB, id(1))).status).toBe(400);

    const answer = await finish(ALICE, id(1));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ ok: true, uploadId: id(1) });
    expect(await readdir(packDir)).toEqual([`pack-${ALICE}-${id(1)}.mrpack`]);

    // Kept, it still takes one of the user's places: with two more open, it
    // is what stands in the way of a third, and gives way to it.
    for (const n of [2, 3]) expect((await piece(ALICE, id(n), 0, 10, new Uint8Array(1))).status).toBe(200);
    expect((await piece(ALICE, id(4), 0, 10, new Uint8Array(1))).status).toBe(200);
    expect(await keptNow()).toEqual([]);
    // Three open uploads are the most: no kept pack makes room for a fourth.
    const fifth = await piece(ALICE, id(5), 0, 10, new Uint8Array(1));
    expect(fifth.status).toBe(429);
    expect((await fifth.json()).code).toBe("UPLOADS_OPEN");
    // Another user's place is their own.
    expect((await piece(BOB, id(4), 0, 10, new Uint8Array(1))).status).toBe(200);
  });

  it("that is kept gives way, the oldest first, to a new upload that finds the places taken only by kept packs", async () => {
    await kept(ALICE, 1, 3000);
    await kept(ALICE, 2, 1000);
    await kept(ALICE, 3, 2000);
    await kept(BOB, 9, 5000);

    expect((await piece(ALICE, id(4), 0, 10, new Uint8Array(1))).status).toBe(200);

    expect(await keptNow()).toEqual([`pack-${ALICE}-${id(2)}.mrpack`, `pack-${ALICE}-${id(3)}.mrpack`, `pack-${BOB}-${id(9)}.mrpack`]);
    // Two kept and one open: the next goes, the oldest kept (3) gives way again.
    expect((await piece(ALICE, id(5), 0, 10, new Uint8Array(1))).status).toBe(200);
    expect(await keptNow()).toEqual([`pack-${ALICE}-${id(2)}.mrpack`, `pack-${BOB}-${id(9)}.mrpack`]);
  });

  it("that is kept is let go of by its user, and by no one else", async () => {
    await kept(ALICE, 1, 0);

    const other = await discard(BOB, id(1));
    expect(other.status).toBe(404);
    expect(await keptNow()).toEqual([`pack-${ALICE}-${id(1)}.mrpack`]);
    expect((await discard(ALICE, "../x")).status).toBe(400);

    expect((await discard(ALICE, id(1))).status).toBe(200);
    expect(await keptNow()).toEqual([]);
    expect((await discard(ALICE, id(1))).status).toBe(404);
  });

  it("that is kept gives way to the finish of an upload that was idle, where only packs stand in the way; three open uploads do not", async () => {
    await kept(ALICE, 1, 2000);
    const pack = await mrpack({ "modrinth.index.json": INDEX });
    expect((await piece(ALICE, id(3), 0, pack.byteLength, pack)).status).toBe(200);
    // Idle for long, the third is no open upload any more, and two more start.
    const long = new Date(Date.now() - 2 * 3600_000);
    await utimes(path.join(packDir, `upload-${ALICE}-${id(3)}.tmp`), long, long);
    for (const n of [4, 5]) expect((await piece(ALICE, id(n), 0, 10, new Uint8Array(1))).status).toBe(200);

    // Two open uploads and a pack: the pack gives way to the third coming back.
    expect((await finish(ALICE, id(3))).status).toBe(200);
    expect(await keptNow()).toEqual([`pack-${ALICE}-${id(3)}.mrpack`]);

    // A third open upload: the pack gives way again.
    expect((await piece(ALICE, id(6), 0, pack.byteLength, pack)).status).toBe(200);
    expect(await keptNow()).toEqual([]);
    // Three open uploads leave one that was idle no place to come back to.
    await utimes(path.join(packDir, `upload-${ALICE}-${id(6)}.tmp`), long, long);
    expect((await piece(ALICE, id(7), 0, 10, new Uint8Array(1))).status).toBe(200);
    const answer = await finish(ALICE, id(6));
    expect(answer.status).toBe(429);
    expect((await answer.json()).code).toBe("UPLOADS_OPEN");
    expect((await readdir(packDir)).some((name) => name.includes(id(6)))).toBe(true);
  });

  it.each([
    ["an index that is no JSON", "{"],
    ["an index without a Minecraft version", JSON.stringify({ name: "Pack", dependencies: {} })],
  ])("with %s is refused when it is read, and removed at once", async (_what, index) => {
    const pack = await mrpack({ "modrinth.index.json": index });
    expect((await piece(ALICE, id(1), 0, pack.byteLength, pack)).status).toBe(200);

    const answer = await finish(ALICE, id(1));

    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ ok: false, error: expect.stringMatching(/modrinth\.index\.json/) });
    expect(await readdir(packDir)).toEqual([]);
    // Nothing of it holds a place.
    for (const n of [2, 3, 4]) expect((await piece(ALICE, id(n), 0, 10, new Uint8Array(1))).status).toBe(200);
  });

  it("that is no modpack is refused when it is read, and removed", async () => {
    const notAPack = new Uint8Array(Buffer.from("not a zip"));
    expect((await piece(ALICE, id(1), 0, notAPack.byteLength, notAPack)).status).toBe(200);

    const answer = await finish(ALICE, id(1));

    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(await answer.json()).toMatchObject({ ok: false, error: expect.stringMatching(/not an \.mrpack/) });
    expect(await readdir(packDir)).toEqual([]);
  });
});
