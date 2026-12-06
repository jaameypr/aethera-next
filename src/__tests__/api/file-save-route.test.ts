import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";

// Saving a file of the file manager: what is sent must be text, and not more
// than the editor takes; otherwise 400, and the file on disk is as it was.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string | string[]> }) => unknown) =>
    (req: NextRequest, params: Record<string, string | string[]>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const OWNER = new mongoose.Types.ObjectId().toString();
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let mongo: MongoMemoryServer;
let root: string;
let serverId: string;
let folder: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-file-save-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");

  await (await import("@/lib/db/connection")).connectDB();
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "P",
    key: "proj",
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const server = await ServerModel.create({
    name: "S",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 1024,
    status: "stopped",
  });
  serverId = String(server._id);
  folder = path.join(root, "run", "proj-mc");
  currentUser = OWNER;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

beforeEach(async () => {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "server.properties"), "motd=Before");
});

async function save(body: unknown) {
  const route = await import("@/app/api/servers/[id]/files/[...path]/route");
  return route.PUT(
    new NextRequest(`http://localhost/api/servers/${serverId}/files/server.properties`, {
      method: "PUT",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { id: serverId, path: ["server.properties"] } as unknown as never,
  );
}

const onDisk = () => readFile(path.join(folder, "server.properties"), "utf8");

describe("opening what is not there", () => {
  it("answers 404 for a missing file, naming it inside the server's folder only", async () => {
    const route = await import("@/app/api/servers/[id]/files/[...path]/route");

    const res = await route.GET(
      new NextRequest(`http://localhost/api/servers/${serverId}/files/nothing/here.txt`),
      { id: serverId, path: ["nothing", "here.txt"] } as unknown as never,
    );

    expect(res.status).toBe(404);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("nothing/here.txt");
    expect(error).not.toContain(root);
  });

  it("answers 400 for a server id that is no id", async () => {
    const route = await import("@/app/api/servers/[id]/files/[...path]/route");

    const res = await route.GET(
      new NextRequest("http://localhost/api/servers/not-an-id/files/x.txt"),
      { id: "not-an-id", path: ["x.txt"] } as unknown as never,
    );

    expect(res.status).toBe(400);
  });
});

describe("opening a file", () => {
  it("answers 413 for a file larger than the editor takes, so the page can offer the download", async () => {
    const { TEXT_FILE_MAX_BYTES } = await import("@/host/limits");
    await writeFile(path.join(folder, "big.log"), "x".repeat(TEXT_FILE_MAX_BYTES + 1));
    const route = await import("@/app/api/servers/[id]/files/[...path]/route");

    const res = await route.GET(
      new NextRequest(`http://localhost/api/servers/${serverId}/files/big.log`),
      { id: serverId, path: ["big.log"] } as unknown as never,
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "TOO_LARGE" });
  });
});

describe("saving a file", () => {
  it("writes the text that was sent", async () => {
    const res = await save({ content: "motd=After" });

    expect(res.status).toBe(200);
    expect(await onDisk()).toBe("motd=After");
    expect(await readdir(folder)).toEqual(["server.properties"]);
  });

  it.each([
    ["no content", {}],
    ["content null", { content: null }],
    ["content as a number", { content: 7 }],
    ["content as an object", { content: { text: "x" } }],
    ["no JSON at all", "not json"],
  ])("refuses %s with 400 and leaves the file as it was", async (_what, body) => {
    const res = await save(body);

    expect(res.status).toBe(400);
    expect(await onDisk()).toBe("motd=Before");
    expect(await readdir(folder)).toEqual(["server.properties"]);
  });

  it("refuses more text than the editor takes, and leaves the file as it was", async () => {
    const { TEXT_FILE_MAX_BYTES } = await import("@/host/limits");

    const res = await save({ content: "x".repeat(TEXT_FILE_MAX_BYTES + 1) });

    expect(res.status).toBe(400);
    expect(await onDisk()).toBe("motd=Before");
  });
});
