import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";

// A user's own uploads, on a throwaway upload directory.

let svc: typeof import("@/lib/services/user-file.service");
let up: typeof import("@/lib/services/user-file-uploads.service");
let UserFileModel: typeof import("@/lib/db/models/user-file").UserFileModel;

let mongo: MongoMemoryServer;
let root: string;
let uploadDir: string;

/** The folder in the upload directory where files arrive. */
const PIECES = ".uploads-in-pieces";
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
  up = await import("@/lib/services/user-file-uploads.service");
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

/** A file as the page sends it: in pieces of 4 bytes, then its finish. */
async function upload(file: File, identifier: string, owner = USER, uploadId: string = randomUUID()) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let at = 0;
  do {
    at = await up.acceptUserFilePiece(owner, uploadId, at, bytes.length, bytes.slice(at, at + 4));
  } while (at < bytes.length);
  return up.finishUserFile(owner, { uploadId, filename: file.name, identifier, type: file.type });
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

describe("a user's uploads", () => {
  it("are stored in the upload folder under a name the server makes", async () => {
    const before = Date.now();

    const doc = await upload(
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
    const doc = await upload(new File(["x"], "data.bin"), "a", USER);

    expect(doc.mimeType).toBe("application/octet-stream");
  });

  it("are listed for their owner only, newest first", async () => {
    const first = await upload(new File(["1"], "one.txt"), "a", USER);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await upload(new File(["2"], "two.txt"), "b", USER);
    await upload(new File(["3"], "other.txt"), "c", new mongoose.Types.ObjectId().toString());

    const listed = await svc.listUserFiles(USER);

    expect(listed.map((f) => String(f._id))).toEqual([String(second._id), String(first._id)]);
  });

  it("are deleted from disk and from the list", async () => {
    const doc = await upload(new File(["x"], "gone.txt"), "a", USER);

    await svc.deleteUserFile(String(doc._id));

    expect(await exists(doc.storagePath)).toBe(false);
    expect(await svc.getUserFile(String(doc._id))).toBeNull();
  });

  it("can be deleted when the file on disk is already gone", async () => {
    const doc = await upload(new File(["x"], "gone.txt"), "a", USER);
    await rm(doc.storagePath);

    await svc.deleteUserFile(String(doc._id));

    expect(await svc.getUserFile(String(doc._id))).toBeNull();
    expect(await readdir(uploadDir)).toEqual([PIECES]);
  });

  it("deleting an upload that does not exist is not an error", async () => {
    await expect(
      svc.deleteUserFile(new mongoose.Types.ObjectId().toString()),
    ).resolves.toBeUndefined();
  });

  it.each(["../escaped.txt", "../../escaped.txt", "a/b.txt", "..", "/etc/escaped.txt"])(
    "are refused under the file name %j, which is not a plain name",
    async (name) => {
      await expect(upload(new File(["evil"], name), "a", USER)).rejects.toThrow(
        "must be a plain file name",
      );

      expect(await exists(path.join(root, "escaped.txt"))).toBe(false);
      expect(await exists(path.join(uploadDir, "escaped.txt"))).toBe(false);
      expect(await exists(path.join(uploadDir, "b.txt"))).toBe(false);
      expect(await UserFileModel.countDocuments()).toBe(0);
    },
  );

  it("are read back as they were stored", async () => {
    const doc = await upload(new File(["world-bytes"], "world.zip"), "a", USER);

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

const OTHER = new mongoose.Types.ObjectId().toString();
const piecesLeft = () => readdir(path.join(uploadDir, PIECES)).catch(() => []);
const bytesOf = (n: number) => new File([new Uint8Array(n)], "f.bin");
const MIB = 1024 * 1024;

describe("an upload to the directory", () => {
  it("leaves nothing of itself behind, and one of no bytes is a file too", async () => {
    await upload(new File(["0123456789"], "a.txt"), "a");
    const empty = await upload(new File([], "empty.txt"), "b");

    expect(await piecesLeft()).toEqual([]);
    expect((await stat(empty.storagePath)).size).toBe(0);
  });

  it("goes on after a piece that was sent twice or skipped ahead: only the place it has is taken", async () => {
    const id = randomUUID();
    const piece = (at: number, text: string) => up.acceptUserFilePiece(USER, id, at, 6, new TextEncoder().encode(text));
    await piece(0, "ab");
    await piece(2, "cd");
    await expect(piece(2, "cd")).rejects.toMatchObject({ size: 4 });
    await expect(piece(5, "f")).rejects.toMatchObject({ size: 4 });
    await expect(up.finishUserFile(USER, { uploadId: id, filename: "a", identifier: "a" })).rejects.toMatchObject({ statusCode: 409 });
    await piece(4, "ef");

    const doc = await up.finishUserFile(USER, { uploadId: id, filename: "a", identifier: "a" });
    expect(await readFile(doc.storagePath, "utf-8")).toBe("abcdef");
  });

  it("finished again (its answer was lost) is the same file, and none after the file is deleted", async () => {
    const id = randomUUID();
    const doc = await upload(new File(["x"], "a.txt"), "a", USER, id);
    const again = () => up.finishUserFile(USER, { uploadId: id, filename: "a.txt", identifier: "a" });

    expect(String((await again())._id)).toBe(String(doc._id));
    expect(await UserFileModel.countDocuments()).toBe(1);

    await svc.deleteUserFile(String(doc._id));
    await expect(again()).rejects.toMatchObject({ statusCode: 404 });
  });

  it("is put in place by the next finish when the panel ended between its record and its file", async () => {
    const id = randomUUID();
    const doc = await upload(new File(["whole"], "a.txt"), "a", USER, id);
    const staged = path.join(uploadDir, PIECES, `upload-${USER}-${id}`);
    await rename(doc.storagePath, `${staged}.tmp`);
    await writeFile(`${staged}.json`, JSON.stringify({ target: { kind: "user-file", id: "directory" }, purpose: "user-file", size: 5 }));

    await up.finishUserFile(USER, { uploadId: id, filename: "a.txt", identifier: "a" });

    expect(await readFile(doc.storagePath, "utf-8")).toBe("whole");
    expect(await piecesLeft()).toEqual([]);
  });

  it("that is finished takes no more pieces: its file is not replaced by a larger one that counts as the first", async () => {
    const id = randomUUID();
    const doc = await upload(new File(["small"], "a.txt"), "a", USER, id);

    await expect(up.acceptUserFilePiece(USER, id, 0, 50, new Uint8Array(50))).rejects.toMatchObject({
      statusCode: 409,
      code: "UPLOAD_FINISHED",
    });
    expect(await piecesLeft()).toEqual([]);
    expect(await readFile(doc.storagePath, "utf-8")).toBe("small");

    // Whatever lies under its id all the same is not put in its place.
    const staged = path.join(uploadDir, PIECES, `upload-${USER}-${id}`);
    await writeFile(`${staged}.tmp`, "much larger");
    await writeFile(`${staged}.json`, JSON.stringify({ target: { kind: "user-file", id: "directory" }, purpose: "user-file", size: 11 }));
    await up.finishUserFile(USER, { uploadId: id, filename: "a.txt", identifier: "a" });
    expect(await readFile(doc.storagePath, "utf-8")).toBe("small");
    expect(await piecesLeft()).toEqual([]);
  });

  it.each([
    ["is gone", null],
    ["is another one", "not the file of the record"],
  ])("is not said to be there when the panel ended between its record and its file and what had arrived %s", async (_what, left) => {
    const id = randomUUID();
    const doc = await upload(new File(["whole"], "a.txt"), "a", USER, id);
    await rm(doc.storagePath);
    if (left !== null) {
      const staged = path.join(uploadDir, PIECES, `upload-${USER}-${id}`);
      await writeFile(`${staged}.tmp`, left);
      await writeFile(`${staged}.json`, JSON.stringify({ target: { kind: "user-file", id: "directory" }, purpose: "user-file", size: left.length }));
    }

    await expect(up.finishUserFile(USER, { uploadId: id, filename: "a.txt", identifier: "a" })).rejects.toMatchObject({ statusCode: 404 });

    expect(await UserFileModel.countDocuments()).toBe(0);
    expect(await piecesLeft()).toEqual([]);
  });

  it("that is cancelled takes a record without a file with it, and never a file that is in place", async () => {
    const broken = randomUUID();
    await rm((await upload(new File(["x"], "a.txt"), "a", USER, broken)).storagePath);
    const whole = randomUUID();
    const doc = await upload(new File(["y"], "b.txt"), "b", USER, whole);

    await up.cancelUserFileUpload(USER, broken);
    await up.cancelUserFileUpload(USER, whole);

    expect((await svc.listUserFiles(USER)).map((f) => f.identifier)).toEqual(["b"]);
    expect(await readFile(doc.storagePath, "utf-8")).toBe("y");
  });

  it("is its user's: another one neither finishes nor cancels it", async () => {
    const id = randomUUID();
    await up.acceptUserFilePiece(USER, id, 0, 2, new Uint8Array(2));

    await expect(up.finishUserFile(OTHER, { uploadId: id, filename: "a", identifier: "a" })).rejects.toMatchObject({ statusCode: 404 });
    await up.cancelUserFileUpload(OTHER, id);

    expect(await up.finishUserFile(USER, { uploadId: id, filename: "a", identifier: "a" })).toMatchObject({ sizeBytes: 2 });
  });

  it("that was cancelled is gone, and a first piece still on its way starts nothing", async () => {
    const id = randomUUID();
    await up.acceptUserFilePiece(USER, id, 0, 4, new Uint8Array(2));
    await up.cancelUserFileUpload(USER, id);

    expect(await piecesLeft()).toEqual([]);
    await expect(up.acceptUserFilePiece(USER, id, 0, 4, new Uint8Array(2))).rejects.toMatchObject({ code: "UPLOAD_CANCELLED" });
  });

  it("under an identifier that is taken is refused and kept: another identifier finishes it", async () => {
    await upload(new File(["first"], "a.zip"), "taken", OTHER);
    const id = randomUUID();
    await expect(upload(new File(["second"], "a.zip"), "taken", USER, id)).rejects.toMatchObject({
      statusCode: 409,
      code: "IDENTIFIER_TAKEN",
    });

    const doc = await up.finishUserFile(USER, { uploadId: id, filename: "a.zip", identifier: "free" });
    expect(await readFile(doc.storagePath, "utf-8")).toBe("second");
  });

  it("keeps a type a browser said only when it is one", async () => {
    const id = randomUUID();
    await up.acceptUserFilePiece(USER, id, 0, 1, new Uint8Array(1));
    const doc = await up.finishUserFile(USER, { uploadId: id, filename: "a", identifier: "a", type: "text/html\r\nX: y" });
    expect(doc.mimeType).toBe("application/octet-stream");
  });
});

describe("the most a user's files may take together", () => {
  beforeEach(() => {
    process.env.AETHERA_USER_FILES_MAX_BYTES = String(4 * MIB);
  });
  afterEach(() => {
    delete process.env.AETHERA_USER_FILES_MAX_BYTES;
    delete process.env.AETHERA_MAX_UPLOAD_BYTES;
  });
  const refused = { statusCode: 413, code: "USER_FILES_LIMIT" };
  const ask = (size: number, owner = USER) => up.checkUserFile(owner, { filename: "f.bin", identifier: "new", size });

  it("counts files and uploads under way, each at least 1 MiB, of the user alone", async () => {
    await upload(bytesOf(3), "tiny");
    await up.acceptUserFilePiece(USER, randomUUID(), 0, 2 * MIB, new Uint8Array(1));

    expect(await up.userFilesUsage(USER)).toMatchObject({ used: 3 * MIB, limit: 4 * MIB });
    expect(await up.userFilesUsage(OTHER)).toMatchObject({ used: 0 });
    await ask(MIB);
    await expect(ask(MIB + 1)).rejects.toMatchObject(refused);
    await ask(4 * MIB, OTHER);
  });

  it("is held by the first piece too, before its body and as it is taken, and two at once do not both fit", async () => {
    const first = () => up.acceptUserFilePiece(USER, randomUUID(), 0, 3 * MIB, new Uint8Array(1));
    const both = await Promise.allSettled([first(), first()]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: refused });
    await expect(up.checkUserFilePiece(USER, randomUUID(), 0, 3 * MIB)).rejects.toMatchObject(refused);
  });

  it("leaves an upload that has its place alone: begun again, it does not count twice", async () => {
    const id = randomUUID();
    await up.acceptUserFilePiece(USER, id, 0, 3 * MIB, new Uint8Array(1));
    await up.checkUserFilePiece(USER, id, 0, 3 * MIB);
    expect(await up.acceptUserFilePiece(USER, id, 0, 3 * MIB, new Uint8Array(2))).toBe(2);
  });

  it("gives its room back with a file that is deleted and an upload that is cancelled", async () => {
    const doc = await upload(bytesOf(3), "tiny");
    const id = randomUUID();
    await up.acceptUserFilePiece(USER, id, 0, 3 * MIB, new Uint8Array(1));
    await expect(ask(1)).rejects.toMatchObject(refused);

    await svc.deleteUserFile(String(doc._id));
    await up.cancelUserFileUpload(USER, id);

    await ask(4 * MIB);
  });

  it("is not all that is asked before a file is sent: its name, its identifier, its size and the disk are too", async () => {
    await upload(bytesOf(1), "taken", OTHER);
    const of = (over: object) => up.checkUserFile(USER, { filename: "f.bin", identifier: "new", size: 1, ...over });
    await of({});
    await expect(of({ identifier: "taken" })).rejects.toMatchObject({ code: "IDENTIFIER_TAKEN" });
    await expect(of({ identifier: "Not Valid" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(of({ identifier: "a".repeat(129) })).rejects.toMatchObject({ statusCode: 400 });
    await expect(of({ filename: "../x" })).rejects.toMatchObject({ code: "INVALID_NAME" });
    await expect(of({ filename: "a".repeat(256) })).rejects.toMatchObject({ code: "INVALID_NAME" });
    for (const size of [-1, 1.5, "1", undefined]) await expect(of({ size })).rejects.toMatchObject({ statusCode: 400 });

    process.env.AETHERA_MAX_UPLOAD_BYTES = "10";
    await expect(of({ size: 11 })).rejects.toMatchObject({ code: "TOO_LARGE", limit: 10 });

    process.env.AETHERA_MAX_UPLOAD_BYTES = process.env.AETHERA_USER_FILES_MAX_BYTES = String(2 ** 52);
    await expect(of({ size: 2 ** 51 })).rejects.toMatchObject({ reason: "NO_DISK_ROOM" });
    expect(await piecesLeft()).toEqual([]);
  });
});

describe("the sweep of the directories", () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);

  it("removes the bytes of a file whose record the database let go of, and nothing that still holds", async () => {
    const over = await upload(new File(["over"], "over.txt"), "over");
    const held = await upload(new File(["held"], "held.txt"), "held");
    const young = await upload(new File(["young"], "young.txt"), "young");
    // Its time is over: the database removed the record.
    await UserFileModel.deleteOne({ _id: over._id });
    await utimes(over.storagePath, ago(50), ago(50));
    // Old by its date on the disk (a copy may have changed it), but its record says it holds.
    await utimes(held.storagePath, ago(50), ago(50));
    // No record, and not old: an upload that is being finished looks like it.
    await UserFileModel.deleteOne({ _id: young._id });
    // A file the panel did not name.
    const own = path.join(uploadDir, "my-own.zip");
    await writeFile(own, "mine");
    await utimes(own, ago(500), ago(500));

    expect(await up.sweepUserFiles()).toBe(1);

    expect(await exists(over.storagePath)).toBe(false);
    for (const file of [held.storagePath, young.storagePath, own]) expect(await exists(file)).toBe(true);
  });

  it("removes an upload that waited for more than a day, with its record", async () => {
    const id = randomUUID();
    await up.acceptUserFilePiece(USER, id, 0, 4, new Uint8Array(2));
    for (const name of await piecesLeft()) await utimes(path.join(uploadDir, PIECES, name), ago(25), ago(25));

    expect(await up.sweepUserFiles()).toBe(2);
    expect(await piecesLeft()).toEqual([]);
  });

  it("has nothing to do without an upload directory, or with an empty one", async () => {
    expect(await up.sweepUserFiles()).toBe(0);
    await mkdir(uploadDir, { recursive: true });
    expect(await up.sweepUserFiles()).toBe(0);
  });
});
