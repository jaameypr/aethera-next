import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";

// A cancel and a piece in flight race: the DELETE can come first. A cancel
// leaves a tombstone, so that a first piece (offset 0) that comes after is
// refused (410 UPLOAD_CANCELLED) and stages nothing: for an import of a backup
// and for a modpack upload as for a server's upload (#134). The tombstone
// survives a restart of the panel (it is in the database, with a TTL), and
// is bounded per user and over all.

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const ALICE = new mongoose.Types.ObjectId().toString();
const BOB = new mongoose.Types.ObjectId().toString();

type Handler = (req: NextRequest, params: never) => Promise<Response>;
let importRoute: { POST: Handler; DELETE: Handler };
let packRoute: { POST: Handler };
let packKeptRoute: { DELETE: (req: NextRequest, params: { uploadId: string }) => Promise<Response> };
let tombstones: typeof import("@/lib/services/upload-tombstones");
let TombstoneModel: typeof import("@/lib/db/models/upload-tombstone").UploadTombstoneModel;
let mongo: MongoMemoryServer;
let root: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-tombstones-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  process.env.AETHERA_BACKUP_DIR = path.join(root, "backups");
  await (await import("@/lib/db/connection")).connectDB();
  importRoute = (await import("@/app/api/backups/import/chunk/route")) as never;
  packRoute = (await import("@/app/api/servers/mrpack/chunk/route")) as never;
  packKeptRoute = (await import("@/app/api/servers/mrpack/[uploadId]/route")) as never;
  tombstones = await import("@/lib/services/upload-tombstones");
  TombstoneModel = (await import("@/lib/db/models/upload-tombstone")).UploadTombstoneModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
  delete process.env.AETHERA_BACKUP_DIR;
});

beforeEach(async () => {
  await TombstoneModel.deleteMany({});
  tombstones.forgetCancelsInMemory();
  await rm(path.join(root, "run"), { recursive: true, force: true });
  await rm(path.join(root, "backups"), { recursive: true, force: true });
});

const headers = (uploadId: string, offset: number, size: number) => ({
  "content-type": "application/octet-stream",
  "x-upload-id": uploadId,
  "x-upload-offset": String(offset),
  "x-upload-size": String(size),
});

async function importPiece(user: string, uploadId: string, offset = 0, size = 10): Promise<Response> {
  currentUser = user;
  return importRoute.POST(
    new NextRequest("http://localhost/api/backups/import/chunk", {
      method: "POST",
      headers: headers(uploadId, offset, size),
      body: new Uint8Array(4),
      duplex: "half",
    } as never),
    {} as never,
  );
}

async function importCancel(user: string, uploadId: string): Promise<Response> {
  currentUser = user;
  return importRoute.DELETE(
    new NextRequest("http://localhost/api/backups/import/chunk", { method: "DELETE", headers: { "x-upload-id": uploadId } }),
    {} as never,
  );
}

async function packPiece(user: string, uploadId: string, offset = 0, size = 10): Promise<Response> {
  currentUser = user;
  return packRoute.POST(
    new NextRequest("http://localhost/api/servers/mrpack/chunk", {
      method: "POST",
      headers: headers(uploadId, offset, size),
      body: new Uint8Array(4),
      duplex: "half",
    } as never),
    {} as never,
  );
}

async function packDiscard(user: string, uploadId: string): Promise<Response> {
  currentUser = user;
  return packKeptRoute.DELETE(new NextRequest(`http://localhost/api/servers/mrpack/${uploadId}`, { method: "DELETE" }), { uploadId });
}

const staged = async (dir: string) => readdir(path.join(root, dir)).catch(() => [] as string[]);

describe("a backup import that was cancelled", () => {
  it("refuses a first piece that comes after the DELETE (410), stages nothing, and leaves another user's id alone", async () => {
    const id = randomUUID();
    expect((await importCancel(ALICE, id)).status).toBe(204);

    const res = await importPiece(ALICE, id);
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ error: "This upload was cancelled", code: "UPLOAD_CANCELLED" });
    expect(await staged("backups/imports")).toEqual([]);

    expect((await importPiece(BOB, id)).status).toBe(200);
    expect((await importPiece(ALICE, randomUUID())).status).toBe(200);
  });

  it("is still refused after the panel restarted (the memory is gone, the database has it)", async () => {
    const id = randomUUID();
    expect((await importCancel(ALICE, id)).status).toBe(204);
    tombstones.forgetCancelsInMemory();

    expect((await importPiece(ALICE, id)).status).toBe(410);
  });

  it("is forgotten once its time has run out", async () => {
    const id = randomUUID();
    await importCancel(ALICE, id);
    tombstones.forgetCancelsInMemory();
    await TombstoneModel.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1_000) } });

    expect((await importPiece(ALICE, id)).status).toBe(200);
  });

  it("keeps a user's cancels bounded (64) without making another user's forgotten", async () => {
    const alices = randomUUID();
    await importCancel(ALICE, alices);
    const bobs = Array.from({ length: 70 }, () => randomUUID());
    for (const id of bobs) await importCancel(BOB, id);
    tombstones.forgetCancelsInMemory();

    expect(await TombstoneModel.countDocuments({ owner: BOB })).toBe(64);
    expect((await importPiece(ALICE, alices)).status).toBe(410);
    expect((await importPiece(BOB, bobs[bobs.length - 1])).status).toBe(410);
    expect((await importPiece(BOB, bobs[0])).status).toBe(200);
  });
});

describe("a modpack upload that was cancelled", () => {
  it("is refused its first piece when it comes after the DELETE (410), and nothing is staged", async () => {
    const id = randomUUID();
    // The wizard let go of it before its first piece arrived: nothing to remove, the answer is 404.
    expect((await packDiscard(ALICE, id)).status).toBe(404);

    const res = await packPiece(ALICE, id);
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ code: "UPLOAD_CANCELLED" });
    expect((await staged("run/.mrpack-uploads")).filter((name) => name.includes(id))).toEqual([]);
  });

  it("removes what had arrived, and is refused a first piece sent again, also after a restart", async () => {
    const id = randomUUID();
    expect((await packPiece(ALICE, id)).status).toBe(200);
    expect((await packDiscard(ALICE, id)).status).toBe(404);
    expect((await staged("run/.mrpack-uploads")).filter((name) => name.includes(id))).toEqual([]);

    tombstones.forgetCancelsInMemory();
    expect((await packPiece(ALICE, id)).status).toBe(410);
    expect((await packPiece(BOB, id)).status).toBe(200);
  });
});
