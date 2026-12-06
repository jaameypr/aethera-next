import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";

// An upload is stored under a name the server makes. Two users who upload a
// file of the same name under the same identifier get two files: neither
// replaces nor deletes the other's.

let mongo: MongoMemoryServer;
let root: string;
const ALICE = new mongoose.Types.ObjectId().toString();
const BOB = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-user-files-"));
  process.env.AETHERA_WORLD_UPLOAD_DIR = root;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_WORLD_UPLOAD_DIR;
});

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe("uploads of two users with the same name", () => {
  it("are two files; deleting one leaves the other", async () => {
    const files = await import("@/lib/services/user-file.service");

    const alice = await files.uploadUserFile(new File(["alice's world"], "world.zip"), "alice-world", ALICE);
    const bob = await files.uploadUserFile(new File(["bob's world"], "world.zip"), "bob-world", BOB);

    expect(alice.storagePath).not.toBe(bob.storagePath);
    expect(alice.originalFilename).toBe("world.zip");
    expect(path.basename(alice.storagePath)).not.toContain("world.zip");

    await files.deleteUserFile(String(bob._id));

    expect(await text(await files.openUserFile(alice))).toBe("alice's world");
  });

  it("under an identifier that is taken: refused, and the first file is untouched with nothing left over", async () => {
    const files = await import("@/lib/services/user-file.service");
    const first = await files.uploadUserFile(new File(["first"], "a.zip"), "taken", ALICE);
    const before = await readdir(root);

    await expect(
      files.uploadUserFile(new File(["second"], "a.zip"), "taken", BOB),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(await text(await files.openUserFile(first))).toBe("first");
    expect(await readdir(root)).toEqual(before);
  });
});
