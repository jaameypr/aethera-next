import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";

// Routes that answer an error with a text of their own follow the same rule
// as every other answer: the panel's own messages as they are, anything else
// (here a Docker error, an error of the file system) as one generic text.

vi.mock("@/lib/auth/jwt", () => ({
  verifyAccessToken: async (token: string) => ({ sub: token, roles: [], iss: "x", type: "access" }),
}));
let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));

const OWNER = new mongoose.Types.ObjectId().toString();
let mongo: MongoMemoryServer;
let root: string;
let serverId: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  root = await mkdtemp(path.join(os.tmpdir(), "aethera-error-texts-"));
  process.env.AETHERA_DATA_DIR = path.join(root, "run");
  await (await import("@/lib/db/connection")).connectDB();
  const { ProjectModel } = await import("@/lib/db/models/project");
  await ProjectModel.collection.insertOne({
    name: "P",
    key: "proj",
    owner: new mongoose.Types.ObjectId(OWNER),
    members: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const { ServerModel } = await import("@/lib/db/models/server");
  const server = await ServerModel.create({
    name: "S",
    projectKey: "proj",
    identifier: "mc",
    runtime: "minecraft",
    image: "itzg/minecraft-server",
    tag: "stable",
    port: 25565,
    memory: 1024,
    status: "running",
    containerId: "c-1",
  });
  serverId = String(server._id);
  currentUser = OWNER;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  await rm(root, { recursive: true, force: true });
  delete process.env.AETHERA_DATA_DIR;
});

afterEach(() => vi.restoreAllMocks());

describe("the metrics of a server", () => {
  it("answer a Docker error with the generic text", async () => {
    const { getLocalHost } = await import("@/lib/hosts");
    vi.spyOn(getLocalHost().containers, "metrics").mockRejectedValue(
      Object.assign(new Error("connect ENOENT /var/run/docker.sock"), { code: "ENOENT", syscall: "connect" }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const route = await import("@/app/api/servers/[id]/metrics/snapshot/route");

    const res = await route.GET(
      new NextRequest(`http://localhost/api/servers/${serverId}/metrics/snapshot`, {
        headers: { cookie: `access_token=${OWNER}` },
      }),
      { params: Promise.resolve({ id: serverId }) },
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error", code: "INTERNAL_ERROR" });
  });
});

describe("a modpack that is processed", () => {
  /** A modpack upload that has arrived whole, as the modpack route leaves it. */
  async function arrived(id: string, content: string) {
    const dir = path.join(root, "run", ".mrpack-uploads");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `upload-${OWNER}-${id}.tmp`), content);
    const record = { target: { kind: "pack", id: "mrpack" }, purpose: "mrpack", size: Buffer.byteLength(content) };
    await writeFile(path.join(dir, `upload-${OWNER}-${id}.json`), JSON.stringify(record));
  }

  it("answers an error of the file system with the generic text, naming no path", async () => {
    const id = "dddddddd-0000-0000-0000-000000000001";
    await arrived(id, "x");
    const { panelStore } = await import("@/lib/hosts");
    vi.spyOn(panelStore().packs, "stagedIndex").mockRejectedValue(
      Object.assign(new Error(`EACCES: permission denied, open '${root}/run/.mrpack-uploads/x.tmp'`), {
        code: "EACCES",
        syscall: "open",
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const route = await import("@/app/api/servers/mrpack/process/route");

    const res = await route.POST(
      new NextRequest("http://localhost/api/servers/mrpack/process", {
        method: "POST",
        body: JSON.stringify({ uploadId: id }),
      }),
      {} as never,
    );

    const text = JSON.stringify(await res.json());
    expect(text).toContain("Internal error");
    expect(text).not.toContain(root);
  });

  it("still says plainly what is wrong with a file that is no .mrpack", async () => {
    const id = "dddddddd-0000-0000-0000-000000000002";
    await arrived(id, "not a zip");
    const route = await import("@/app/api/servers/mrpack/process/route");

    const res = await route.POST(
      new NextRequest("http://localhost/api/servers/mrpack/process", {
        method: "POST",
        body: JSON.stringify({ uploadId: id }),
      }),
      {} as never,
    );

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("not an .mrpack file");
  });
});
