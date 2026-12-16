import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

// The directory's upload over its routes: asked first, sent in pieces,
// finished, downloaded.

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/guards", () => ({
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: unknown }) => Promise<Response>) =>
    async (req: NextRequest, ctx: { params: Promise<unknown> }) =>
      handler(req, { session: { userId: who.userId }, params: await ctx.params }),
}));

import { POST as check } from "@/app/api/files/check/route";
import { POST as chunk, DELETE as cancel } from "@/app/api/files/chunk/route";
import { POST as finish } from "@/app/api/files/finish/route";
import { GET as download } from "@/app/api/files/[id]/route";
import { UserFileModel } from "@/lib/db/models/user-file";

const ALICE = new mongoose.Types.ObjectId().toString();
const BOB = new mongoose.Types.ObjectId().toString();
const none = { params: Promise.resolve({}) };
let mongo: MongoMemoryServer;
let root: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-file-routes-"));
  process.env.AETHERA_WORLD_UPLOAD_DIR = root;
  await (await import("@/lib/db/connection")).connectDB();
  await UserFileModel.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_WORLD_UPLOAD_DIR;
});
beforeEach(async () => {
  who.userId = ALICE;
  await UserFileModel.deleteMany({});
});
afterEach(() => {
  delete process.env.AETHERA_USER_FILES_MAX_BYTES;
});

const json = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function piece(uploadId: string, offset: number, size: number, data: string, headers: Record<string, string> = {}) {
  return chunk(
    new NextRequest("http://localhost/api/files/chunk", {
      method: "POST",
      headers: { "x-upload-id": uploadId, "x-upload-offset": String(offset), "x-upload-size": String(size), ...headers },
      body: data,
    }),
    none,
  );
}

describe("a file for the directory", () => {
  it("is asked for, sent, finished and downloaded under its own name, by its owner alone", async () => {
    const id = randomUUID();
    expect((await check(json("/api/files/check", { filename: "meine Wält.zip", identifier: "welt", size: 6 }), none)).status).toBe(204);
    expect(await (await piece(id, 0, 6, "abc")).json()).toEqual({ size: 3 });
    const wrong = await piece(id, 5, 6, "f");
    expect([wrong.status, await wrong.json()]).toEqual([409, expect.objectContaining({ code: "UPLOAD_OFFSET", size: 3 })]);
    await piece(id, 3, 6, "def");

    const done = await finish(json("/api/files/finish", { uploadId: id, filename: "meine Wält.zip", identifier: "welt", type: "text/html" }), none);
    expect(done.status).toBe(201);
    const file = (await done.json()) as Record<string, unknown>;
    expect(file).toMatchObject({ identifier: "welt", originalFilename: "meine Wält.zip", sizeBytes: 6 });
    // Where it is on the panel's disk is none of the page's.
    expect(JSON.stringify(file)).not.toContain("upload-");

    const of = { params: Promise.resolve({ id: String(file._id) }) };
    const got = await download(new NextRequest("http://localhost/x"), of);
    expect(Object.fromEntries(got.headers)).toMatchObject({
      "content-disposition": "attachment; filename*=UTF-8''meine%20W%C3%A4lt.zip",
      "content-type": "application/octet-stream",
      "content-length": "6",
      "x-content-type-options": "nosniff",
    });
    expect(await got.text()).toBe("abcdef");
    who.userId = BOB;
    expect((await download(new NextRequest("http://localhost/x"), of)).status).toBe(403);
  });

  it("is refused before it is sent, with a code and the limit for the page to say", async () => {
    process.env.AETHERA_USER_FILES_MAX_BYTES = String(2 * 1024 * 1024);
    const ask = (size: unknown) => check(json("/api/files/check", { filename: "f", identifier: "f", size }), none);

    const over = await ask(2 * 1024 * 1024 + 1);
    expect([over.status, (await over.json()).code]).toEqual([413, "USER_FILES_LIMIT"]);
    const large = await ask(Number.MAX_SAFE_INTEGER);
    expect([large.status, await large.json()]).toEqual([413, expect.objectContaining({ code: "TOO_LARGE", limit: expect.any(Number) })]);
    expect((await check(new NextRequest("http://localhost/x", { method: "POST", body: "{" }), none)).status).toBe(400);
  });

  it("is refused at its first piece as well, the body unread", async () => {
    process.env.AETHERA_USER_FILES_MAX_BYTES = String(2 * 1024 * 1024);
    let read = false;
    const body = new ReadableStream<Uint8Array>(
      { pull(c) { read = true; c.enqueue(new Uint8Array(1)); c.close(); } },
      { highWaterMark: 0 },
    );
    const req = new Request("http://localhost/api/files/chunk", {
      method: "POST",
      headers: { "x-upload-id": randomUUID(), "x-upload-offset": "0", "x-upload-size": String(3 * 1024 * 1024) },
      body,
      duplex: "half",
    } as RequestInit);
    const res = await chunk(req as unknown as NextRequest, none);
    expect([res.status, (await res.json()).code, read]).toEqual([413, "USER_FILES_LIMIT", false]);
  });

  it("is not taken under an id that is none, and a cancelled one is gone", async () => {
    expect((await piece("../../x", 0, 1, "a")).status).toBe(400);
    const id = randomUUID();
    await piece(id, 0, 2, "a");
    const gone = await cancel(new NextRequest("http://localhost/x", { method: "DELETE", headers: { "x-upload-id": id } }), none);
    expect(gone.status).toBe(204);
    expect((await finish(json("/api/files/finish", { uploadId: id, filename: "f", identifier: "f" }), none)).status).toBe(404);
  });
});
