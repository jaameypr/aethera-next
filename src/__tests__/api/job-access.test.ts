import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// A backup job's status and its progress stream are shown to the user who
// started the job, and to a user who may work with the backups of the job's
// server; an upload's job to a user who may handle the files of its server.
// Nobody else learns that the job exists.

let currentUser = "";
vi.mock("@/lib/auth/guards", () => ({
  requireSession: async () => ({ userId: currentUser, roles: [] }),
  withAuth:
    (handler: (req: NextRequest, ctx: { session: { userId: string }; params: Record<string, string> }) => unknown) =>
    (req: NextRequest, params: Record<string, string>) =>
      handler(req, { session: { userId: currentUser }, params }),
}));
vi.mock("@/lib/auth/jwt", () => ({
  verifyAccessToken: async (token: string) => ({ sub: token, roles: [], iss: "x", type: "access" }),
}));

const OWNER = new mongoose.Types.ObjectId().toString();
const STARTER = new mongoose.Types.ObjectId().toString();
const HELPER = new mongoose.Types.ObjectId().toString();
const STRANGER = new mongoose.Types.ObjectId().toString();
/** May handle the server's files, not its backups. */
const FILER = new mongoose.Types.ObjectId().toString();

let mongo: MongoMemoryServer;
let restoreJob: string;
let importJob: string;
let uploadJob: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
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
    status: "stopped",
    access: [
      { userId: new mongoose.Types.ObjectId(HELPER), permissions: ["server.backups"] },
      { userId: new mongoose.Types.ObjectId(FILER), permissions: ["server.files"] },
    ],
  });
  const { AsyncJobModel } = await import("@/lib/db/models/async-job");
  restoreJob = String(
    (
      await AsyncJobModel.create({
        type: "backup:restore",
        status: "done",
        progress: 100,
        message: "Done",
        payload: { serverId: String(server._id), actorId: STARTER, backupId: "b", components: ["world"] },
      })
    )._id,
  );
  importJob = String(
    (
      await AsyncJobModel.create({
        type: "backup:import",
        status: "done",
        progress: 100,
        message: "Done",
        payload: { actorId: STARTER },
      })
    )._id,
  );
  uploadJob = String(
    (
      await AsyncJobModel.create({
        type: "upload:finish",
        status: "done",
        progress: 100,
        message: "Done",
        payload: { actorId: STARTER, serverId: String(server._id), uploadId: "u", purpose: "file" },
        result: { path: "plugins/secret.jar" },
      })
    )._id,
  );
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

async function status(user: string, jobId: string) {
  currentUser = user;
  const route = await import("@/app/api/jobs/[jobId]/route");
  return route.GET(new NextRequest(`http://localhost/api/jobs/${jobId}`), { jobId } as unknown as never);
}

async function progress(user: string, jobId: string): Promise<string> {
  const route = await import("@/app/api/jobs/[jobId]/progress/route");
  const req = new NextRequest(`http://localhost/api/jobs/${jobId}/progress`, {
    headers: { cookie: `access_token=${user}` },
  });
  const res = await route.GET(req, { params: Promise.resolve({ jobId }) });
  return res.status === 200 ? await res.text() : `status ${res.status}`;
}

describe("the status of a job", () => {
  it.each([
    ["the user who started it", STARTER],
    ["the project's owner", OWNER],
    ["a user who may work with the server's backups", HELPER],
  ])("is shown to %s", async (_who, user) => {
    expect((await status(user, restoreJob)).status).toBe(200);
  });

  it("is not shown to anyone else, as if there were no job", async () => {
    const res = await status(STRANGER, restoreJob);

    expect(res.status).toBe(404);
  });

  it("of a job about no server is shown to the user who started it only", async () => {
    expect((await status(STARTER, importJob)).status).toBe(200);
    expect((await status(OWNER, importJob)).status).toBe(404);
  });

  it("of a backup job is not shown to a user who may handle the server's files only", async () => {
    expect((await status(FILER, restoreJob)).status).toBe(404);
  });

  it.each([
    ["the user who started it", STARTER],
    ["the project's owner", OWNER],
    ["a user who may handle the server's files", FILER],
  ])("of an upload is shown to %s", async (_who, user) => {
    expect((await status(user, uploadJob)).status).toBe(200);
  });

  it("of an upload is not shown to a user who may work with the server's backups only", async () => {
    expect((await status(HELPER, uploadJob)).status).toBe(404);
    expect((await status(STRANGER, uploadJob)).status).toBe(404);
  });
});

describe("the progress stream of a job", () => {
  it("is shown to the user who started it", async () => {
    expect(await progress(STARTER, restoreJob)).toContain('"status":"done"');
  });

  it("is not shown to anyone else", async () => {
    const answer = await progress(STRANGER, restoreJob);

    expect(answer).not.toContain('"status":"done"');
  });

  it("of an upload is shown to a user who may handle the server's files, not to one who may work with its backups only", async () => {
    expect(await progress(FILER, uploadJob)).toContain('"status":"done"');
    expect(await progress(HELPER, uploadJob)).toBe("status 404");
  });
});
