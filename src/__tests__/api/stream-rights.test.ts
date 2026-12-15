import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { SignJWT } from "jose";
import { ends, goesOn } from "../helpers/streams";

// A stream is one request for as long as its page is open: what it was opened
// with (access to a server or its project, a permission) may be taken away
// meanwhile, while the account stays. It is asked again all along, and the
// stream ends with it.

vi.mock("systeminformation", () => ({
  currentLoad: async () => ({ currentLoad: 1 }),
  mem: async () => ({ used: 1, total: 2 }),
}));
vi.mock("@/lib/docker/metrics-hub", () => ({
  subscribeMetrics: () => ({ history: [], unsubscribe: () => {} }),
}));
vi.mock("@/lib/hosts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hosts")>()),
  hostFor: () => ({ containers: { followLogs: async () => ({ stop: () => {} }) } }),
}));

const oid = () => new mongoose.Types.ObjectId().toString();
const OWNER = oid();
const MEMBER = oid();
/** On the server alone, not in its project. */
const GUEST = oid();
const ADMIN = oid();

let mongo: MongoMemoryServer;
let guards: typeof import("@/lib/auth/guards");
let sse: typeof import("@/lib/api/sse");
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let ProjectModel: typeof import("@/lib/db/models/project").ProjectModel;
let ServerModel: typeof import("@/lib/db/models/server").ServerModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;
let removeMember: typeof import("@/lib/services/project.service").removeMember;

type Route = (req: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const routes: Record<string, Route> = {};

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  guards = await import("@/lib/auth/guards");
  sse = await import("@/lib/api/sse");
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  ProjectModel = (await import("@/lib/db/models/project")).ProjectModel;
  ServerModel = (await import("@/lib/db/models/server")).ServerModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
  removeMember = (await import("@/lib/services/project.service")).removeMember;
  routes.log = (await import("@/app/api/servers/[id]/logs/stream/route")).GET as never;
  routes.load = (await import("@/app/api/servers/[id]/metrics/stream/route")).GET as never;
  routes.job = (await import("@/app/api/jobs/[jobId]/progress/route")).GET as never;
  routes.system = (await import("@/app/api/admin/system/metrics/stream/route")).GET as never;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let server: string;
let job: string;
let abort: AbortController;

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  abort = new AbortController();
  for (const model of [UserModel, ProjectModel, ServerModel, AsyncJobModel]) await model.collection.deleteMany({});
  const id = (text: string) => new mongoose.Types.ObjectId(text);
  await UserModel.create(
    [OWNER, MEMBER, GUEST, ADMIN].map((user, n) => ({
      _id: id(user),
      username: `user${n}`,
      email: `user${n}@test.local`,
      passwordHash: "x",
      permissions: user === ADMIN ? [{ name: "admin.system", allow: true }] : [],
    })),
  );
  await ProjectModel.create({
    name: "P",
    key: "proj",
    owner: id(OWNER),
    members: [{ userId: id(MEMBER), role: "viewer" }],
  });
  server = String(
    (
      await ServerModel.create({
        name: "S",
        projectKey: "proj",
        identifier: "mc",
        runtime: "minecraft",
        image: "itzg/minecraft-server",
        tag: "stable",
        port: 25565,
        memory: 1024,
        status: "running",
        containerId: "c1",
        access: [MEMBER, GUEST].map((user) => ({ userId: id(user), permissions: ["server.console", "server.backups"] })),
      })
    )._id,
  );
  job = String(
    (
      await AsyncJobModel.create({
        type: "backup:restore",
        status: "running",
        progress: 5,
        message: "…",
        payload: { serverId: server, actorId: OWNER, backupId: "b", components: ["world"] },
      })
    )._id,
  );
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  abort.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(route: Route, user: string, params: Record<string, string> = {}, login?: string): Promise<Response> {
  const token = login ?? (await signAccessToken(user, [])).token;
  const request = new NextRequest("http://localhost/api/x", {
    headers: { cookie: `access_token=${token}` },
    signal: abort.signal,
  });
  const response = await route(request, { params: Promise.resolve(params) });
  expect(response.status).toBe(200);
  return response;
}
const openServers = (kind: string, user: string) => open(routes[kind], user, kind === "job" ? { jobId: job } : { id: server });

const withoutAccess = (user: string) =>
  ServerModel.updateOne({ _id: server }, { $pull: { access: { userId: new mongoose.Types.ObjectId(user) } } });

describe("a stream of a server (its log, its load, a job on it) ends within a minute", () => {
  it.each(["log", "load", "job"])("%s: once its user is out of the project, and no other's does", async (kind) => {
    const [theirs, owners, guests] = [
      await openServers(kind, MEMBER),
      await openServers(kind, OWNER),
      await openServers(kind, GUEST),
    ];
    await removeMember("proj", MEMBER);
    expect(await goesOn(theirs)).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(await ends(theirs)).toBe(true);
    expect(await goesOn(owners)).toBe(true);
    expect(await goesOn(guests)).toBe(true);
  });

  it.each(["log", "load", "job"])("%s: once the access to the server is taken away", async (kind) => {
    const theirs = await openServers(kind, GUEST);
    await withoutAccess(GUEST);
    vi.advanceTimersByTime(60_000);
    expect(await ends(theirs)).toBe(true);
  });

  it("job: once its user may no longer work with the backups, though with the server", async () => {
    const theirs = await openServers("job", GUEST);
    await ServerModel.updateOne(
      { _id: server, "access.userId": new mongoose.Types.ObjectId(GUEST) },
      { $set: { "access.$.permissions": ["server.console"] } },
    );
    vi.advanceTimersByTime(60_000);
    expect(await ends(theirs)).toBe(true);
  });

  it.each(["log", "load"])("%s: once the server is gone", async (kind) => {
    const owners = await openServers(kind, OWNER);
    await ServerModel.deleteOne({ _id: server });
    vi.advanceTimersByTime(60_000);
    expect(await ends(owners)).toBe(true);
  });
});

describe("a stream for who has a permission", () => {
  it("ends once the permission is taken away", async () => {
    const response = await open(routes.system, ADMIN);
    expect(await goesOn(response)).toBe(true);
    await UserModel.updateOne({ _id: ADMIN }, { $set: { permissions: [] } });
    vi.advanceTimersByTime(60_000);
    expect(await ends(response)).toBe(true);
  });
});

describe("what a stream was opened with", () => {
  const streaming = (allowed: () => Promise<boolean>) =>
    guards.withAuth(async (req) => sse.sseResponse(req.signal, () => {}, { allowed })) as Route;

  it("ends with the login it was opened with, also when its user has signed out meanwhile and nobody renews it", async () => {
    const until = (seconds: number) =>
      new SignJWT({ roles: [], type: "access" })
        .setProtectedHeader({ alg: "HS256" })
        .setSubject(OWNER)
        .setIssuer("aethera-test")
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + seconds)
        .sign(new TextEncoder().encode(process.env.JWT_SECRET));
    const short = await open(streaming(async () => true), OWNER, {}, await until(2));
    const long = await open(streaming(async () => true), OWNER, {}, await until(30));
    expect(await goesOn(short)).toBe(true);
    expect(await ends(short)).toBe(true);
    expect(await goesOn(long)).toBe(true);
  });

  it("is asked at once as well: it may have been taken away while the stream was opened", async () => {
    expect(await ends(await open(streaming(async () => false), OWNER))).toBe(true);
  });

  it("is not lost when only the database is away", async () => {
    const allowed = vi.fn(async () => {
      throw new Error("no server");
    });
    const response = await open(streaming(allowed), OWNER);
    vi.advanceTimersByTime(60_000);
    expect(await goesOn(response)).toBe(true);
    expect(allowed).toHaveBeenCalled();
  });

  it("is no longer asked once the stream has ended", async () => {
    const allowed = vi.fn(async () => true);
    const response = await open(streaming(allowed), OWNER);
    expect(await goesOn(response)).toBe(true);
    abort.abort();
    const asked = allowed.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    vi.advanceTimersByTime(60_000);
    expect(await ends(response)).toBe(true);
    expect(allowed).toHaveBeenCalledTimes(asked);
  });
});
