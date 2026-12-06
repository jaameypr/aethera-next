import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";

// A user's own uploads, on a throwaway upload directory.

let svc: typeof import("@/lib/services/user-file.service");
let UserFileModel: typeof import("@/lib/db/models/user-file").UserFileModel;

let mongo: MongoMemoryServer;
let root: string;
let uploadDir: string;

const USER = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-uploads-"));
  uploadDir = path.join(root, "world_upload");
  process.env.AETHERA_WORLD_UPLOAD_DIR = uploadDir;

  svc = await import("@/lib/services/user-file.service");
  UserFileModel = (await import("@/lib/db/models/user-file")).UserFileModel;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_WORLD_UPLOAD_DIR;
});

beforeEach(async () => {
  await UserFileModel.deleteMany({});
  await rm(uploadDir, { recursive: true, force: true });
});

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

describe("a user's uploads", () => {
  it("are stored in the upload folder under a name the server makes", async () => {
    const before = Date.now();

    const doc = await svc.uploadUserFile(
      new File(["world-bytes"], "world.zip", { type: "application/zip" }),
      "my-world",
      USER,
    );

    expect(path.dirname(doc.storagePath)).toBe(uploadDir);
    expect(path.basename(doc.storagePath)).toMatch(/^upload-[0-9a-f-]{36}$/);
    expect(await readFile(doc.storagePath, "utf-8")).toBe("world-bytes");
    expect(doc).toMatchObject({
      identifier: "my-world",
      originalFilename: "world.zip",
      mimeType: "application/zip",
      sizeBytes: 11,
    });
    expect(String(doc.userId)).toBe(USER);
    const lifetime = new Date(doc.expiresAt).getTime() - before;
    expect(lifetime).toBeGreaterThanOrEqual(48 * 60 * 60 * 1000);
    expect(lifetime).toBeLessThan(48 * 60 * 60 * 1000 + 60_000);
  });

  it("get a general type when the upload names none", async () => {
    const doc = await svc.uploadUserFile(new File(["x"], "data.bin"), "a", USER);

    expect(doc.mimeType).toBe("application/octet-stream");
  });

  it("are listed for their owner only, newest first", async () => {
    const first = await svc.uploadUserFile(new File(["1"], "one.txt"), "a", USER);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await svc.uploadUserFile(new File(["2"], "two.txt"), "b", USER);
    await svc.uploadUserFile(new File(["3"], "other.txt"), "c", new mongoose.Types.ObjectId().toString());

    const listed = await svc.listUserFiles(USER);

    expect(listed.map((f) => String(f._id))).toEqual([String(second._id), String(first._id)]);
  });

  it("are deleted from disk and from the list", async () => {
    const doc = await svc.uploadUserFile(new File(["x"], "gone.txt"), "a", USER);

    await svc.deleteUserFile(String(doc._id));

    expect(await exists(doc.storagePath)).toBe(false);
    expect(await svc.getUserFile(String(doc._id))).toBeNull();
  });

  it("can be deleted when the file on disk is already gone", async () => {
    const doc = await svc.uploadUserFile(new File(["x"], "gone.txt"), "a", USER);
    await rm(doc.storagePath);

    await svc.deleteUserFile(String(doc._id));

    expect(await svc.getUserFile(String(doc._id))).toBeNull();
    expect(await readdir(uploadDir)).toEqual([]);
  });

  it("deleting an upload that does not exist is not an error", async () => {
    await expect(
      svc.deleteUserFile(new mongoose.Types.ObjectId().toString()),
    ).resolves.toBeUndefined();
  });

  it.each(["../escaped.txt", "../../escaped.txt", "a/b.txt", "..", "/etc/escaped.txt"])(
    "are refused under the file name %j, which is not a plain name",
    async (name) => {
      await expect(svc.uploadUserFile(new File(["evil"], name), "a", USER)).rejects.toThrow(
        "must be a plain file name",
      );

      expect(await exists(path.join(root, "escaped.txt"))).toBe(false);
      expect(await exists(path.join(uploadDir, "escaped.txt"))).toBe(false);
      expect(await exists(path.join(uploadDir, "b.txt"))).toBe(false);
      expect(await UserFileModel.countDocuments()).toBe(0);
    },
  );

  it("are read back as they were stored", async () => {
    const doc = await svc.uploadUserFile(new File(["world-bytes"], "world.zip"), "a", USER);

    const stream = await svc.openUserFile(doc);

    expect(await new Response(stream).text()).toBe("world-bytes");
  });

  it("are not read, and not deleted, where a record points outside the upload folder", async () => {
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "not an upload");
    const doc = await UserFileModel.create({
      identifier: "outside",
      originalFilename: "outside.txt",
      storagePath: outside,
      mimeType: "text/plain",
      sizeBytes: 13,
      userId: USER,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(svc.openUserFile(doc)).rejects.toThrow("outside the upload directory");
    await svc.deleteUserFile(String(doc._id));

    expect(await readFile(outside, "utf-8")).toBe("not an upload");
    expect(await svc.getUserFile(String(doc._id))).toBeNull();
  });
});
