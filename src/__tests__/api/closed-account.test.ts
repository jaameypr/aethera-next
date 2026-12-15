import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// An account that is disabled or deleted is out at once, not when its access
// token runs out: the API answers 401, a page and a server action send to the
// login, a stream that is open ends, and no new token is given.

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
const jar = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "access_token" && jar.token ? { value: jar.token } : undefined),
  }),
}));

let mongo: MongoMemoryServer;
let guards: typeof import("@/lib/auth/guards");
let users: typeof import("@/lib/services/user.service");
let sse: typeof import("@/lib/api/sse");
let jwt: typeof import("@/lib/auth/jwt");
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let AsyncJobModel: typeof import("@/lib/db/models/async-job").AsyncJobModel;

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
  users = await import("@/lib/services/user.service");
  sse = await import("@/lib/api/sse");
  jwt = await import("@/lib/auth/jwt");
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  AsyncJobModel = (await import("@/lib/db/models/async-job")).AsyncJobModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

let ID: string;
let OTHER: string;

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  jar.token = "";
  await UserModel.deleteMany({});
  const create = async (username: string) =>
    String((await UserModel.create({ username, email: `${username}@test.local`, passwordHash: "x" }))._id);
  ID = await create("someone");
  OTHER = await create("other");
});
afterEach(() => vi.useRealTimers());

/** The ways an account is closed: by the admin pages and the API, all through the user service. */
const CLOSED = [
  ["disabled", () => users.setEnabled(ID, false)],
  ["disabled by an edit", () => users.updateUser(ID, { enabled: false })],
  ["deleted", () => users.deleteUser(ID, ID)],
] as const;

const tokenOf = async (userId: string) => (await jwt.signAccessToken(userId, [])).token;
const request = async (userId: string, method = "GET") =>
  new NextRequest("http://localhost/api/x", { method, headers: { cookie: `access_token=${await tokenOf(userId)}` } });
const context = (params: Record<string, string> = {}) => ({ params: Promise.resolve(params) });

describe("a request with the token of an account that is closed", () => {
  it.each(CLOSED)("%s: 401, and the handler never runs", async (_how, close) => {
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const route = guards.withAuth(handler);
    expect((await route(await request(ID), context())).status).toBe(200);

    await close();
    const res = await route(await request(ID, "POST"), context());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect((await route(await request(OTHER), context())).status).toBe(200);
  });

  it("is told so also in maintenance, before it is told of that", async () => {
    await users.setEnabled(ID, false);
    globalThis.aetheraMaintenance = { loaded: true, value: { reason: "move", since: new Date() } as never };
    const route = guards.withAuth(async () => Response.json({ ok: true }));
    expect((await route(await request(ID, "POST"), context())).status).toBe(401);
    expect((await route(await request(OTHER, "POST"), context())).status).toBe(503);
  });

  it.each([
    ["disabled", () => users.setEnabled(ID, false), () => users.setEnabled(ID, true)],
    ["disabled by an edit", () => users.updateUser(ID, { enabled: false }), () => users.updateUser(ID, { enabled: true })],
  ])("%s: stays out once the account is enabled again, and a new login is let in", async (_how, disable, enable) => {
    const { startSession } = await import("@/lib/auth/sessions");
    const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
    const account = async () => (await UserModel.findById(ID).select("roles sessionEpoch").lean())!;
    const route = guards.withAuth(async () => Response.json({ ok: true }));
    const before = await request(ID);
    await startSession(await account(), true);
    await startSession((await UserModel.findById(OTHER).select("roles sessionEpoch").lean())!, true);

    await disable();
    await enable();
    expect((await route(before, context())).status).toBe(401);
    // No refresh token gives a new one either; another account's is left alone.
    expect(await RefreshTokenModel.countDocuments({ userId: ID, revoked: false })).toBe(0);
    expect(await RefreshTokenModel.countDocuments({ userId: OTHER, revoked: false })).toBe(1);

    const { token } = await jwt.signAccessToken(ID, [], (await account()).sessionEpoch);
    const after = new NextRequest("http://localhost/api/x", { headers: { cookie: `access_token=${token}` } });
    expect((await route(after, context())).status).toBe(200);
  });

  it("is not told out by an edit that leaves the account enabled", async () => {
    const route = guards.withAuth(async () => Response.json({ ok: true }));
    const before = await request(ID);
    await users.updateUser(ID, { enabled: true, email: "new@test.local" });
    await users.setEnabled(ID, true);
    expect((await route(before, context())).status).toBe(200);
  });

  it.each(CLOSED)("%s: a page and a server action send it to the login", async (_how, close) => {
    const { searchUsersAction } = await import("@/app/(app)/actions/projects");
    jar.token = await tokenOf(ID);
    await expect(guards.requireSession()).resolves.toMatchObject({ userId: ID });
    await expect(searchUsersAction({ q: "x" })).resolves.toEqual([]);

    await close();
    await expect(guards.requireSession()).rejects.toThrow("redirect /login");
    await expect(searchUsersAction({ q: "x" })).rejects.toThrow("redirect /login");
  });

  it("is refused by the routes that answer a job's progress and a server's load", async () => {
    const progress = (await import("@/app/api/jobs/[jobId]/progress/route")).GET;
    const snapshot = (await import("@/app/api/servers/[id]/metrics/snapshot/route")).GET;
    const missing = String(new mongoose.Types.ObjectId());
    expect((await progress(await request(ID), context({ jobId: missing }))).status).toBe(404);
    expect((await snapshot(await request(ID), context({ id: missing }))).status).toBe(404);

    await users.setEnabled(ID, false);
    expect((await progress(await request(ID), context({ jobId: missing }))).status).toBe(401);
    expect((await snapshot(await request(ID), context({ id: missing }))).status).toBe(401);
  });

  it.each(CLOSED)("%s: its refresh token gives no new one", async (_how, close) => {
    const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
    await RefreshTokenModel.deleteMany({});
    const { POST } = await import("@/app/api/auth/refresh/route");
    const { token, expiresAt } = await jwt.signRefreshToken(ID, "first");
    await RefreshTokenModel.create({ userId: ID, jti: "first", familyId: "first", expiresAt, revoked: false });
    const refresh = () =>
      POST(new NextRequest("http://localhost/api/auth/refresh", { method: "POST", headers: { cookie: `refresh_token=${token}` } }));

    await close();
    expect((await refresh()).status).toBe(401);
    expect(await RefreshTokenModel.countDocuments({ revoked: false })).toBe(0);
  });
});

/** Whether the stream has ended, after a moment. */
async function ended(response: Response): Promise<boolean> {
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 150)),
      ]);
      if (!next) return false;
      if (next.done) return true;
    }
  } finally {
    reader.releaseLock();
  }
}

describe("a stream that is open when its account is closed", () => {
  const cleanup = vi.fn();
  const stream = async (userId: string, before?: () => Promise<unknown>) => {
    const abort = new AbortController();
    const route = guards.withAuth(async () => {
      await before?.();
      return sse.sseResponse(abort.signal, (channel) => {
        channel.onClose(cleanup);
        channel.send(null, { line: "x" });
      });
    });
    return { response: await route(await request(userId), context()), abort };
  };
  beforeEach(() => cleanup.mockReset());

  it.each(CLOSED)("%s: ends at once, and what it held is let go; another's goes on", async (_how, close) => {
    const mine = await stream(ID);
    const others = await stream(OTHER);
    expect(await ended(mine.response)).toBe(false);

    await close();
    expect(await ended(mine.response)).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await ended(others.response)).toBe(false);
    others.abort.abort();
    expect(globalThis.aetheraAccountStreams?.size).toBe(0);
  });

  it("ends when it was closed while the stream was being opened", async () => {
    const { response } = await stream(ID, () => users.setEnabled(ID, false));
    expect(await ended(response)).toBe(true);
  });

  it("ends within a minute when it was closed in the database itself", async () => {
    const real = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { response } = await stream(ID);
    await new Promise((resolve) => real(resolve, 100));
    await UserModel.collection.updateOne({ username: "someone" }, { $set: { enabled: false } });
    expect(await ended(response)).toBe(false);

    vi.advanceTimersByTime(60_000);
    expect(await ended(response)).toBe(true);
  });

  it("goes on when only the database is away", async () => {
    const { response, abort } = await stream(ID);
    await new Promise((resolve) => setTimeout(resolve, 100));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const other = await stream(OTHER);
    const exists = vi.spyOn(UserModel, "exists").mockRejectedValue(new Error("no server"));
    vi.advanceTimersByTime(60_000);
    expect(await ended(other.response)).toBe(false);
    exists.mockRestore();
    abort.abort();
    other.abort.abort();
    expect(await ended(response)).toBe(true);
  });

  it("also the progress of a job that still runs", async () => {
    const job = await AsyncJobModel.create({
      type: "backup:import",
      status: "running",
      progress: 5,
      message: "…",
      payload: { actorId: ID },
    });
    const { GET } = await import("@/app/api/jobs/[jobId]/progress/route");
    const response = await GET(await request(ID), context({ jobId: String(job._id) }));
    expect(response.status).toBe(200);
    expect(await ended(response)).toBe(false);

    await users.setEnabled(ID, false);
    expect(await ended(response)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The scan: nothing goes round the guards
// ---------------------------------------------------------------------------

const SRC = join(process.cwd(), "src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}
const naming = (pattern: RegExp) =>
  sources(SRC)
    .filter((file) => pattern.test(readFileSync(file, "utf-8")))
    .map((file) => relative(SRC, file).split(sep).join("/"))
    .sort();

describe("every part of the panel", () => {
  it("takes the session from the guards, which ask for the account: none reads the token itself", () => {
    // The middleware has no database; whatever it lets through asks again.
    expect(naming(/\bverifyAccessToken\b/)).toEqual(["lib/auth/guards.ts", "lib/auth/jwt.ts", "middleware.ts"]);
    expect(naming(/\bgetSession\b/)).toEqual(["lib/auth/guards.ts"]);
  });

  it("streams through sseResponse, which the guards end with the account", () => {
    // The second asks for one: it is the browser's side.
    expect(naming(/text\/event-stream/)).toEqual(["lib/api/sse.ts", "lib/streams/event-stream.ts"]);
  });

  it("says what a stream was opened with, for the guards to ask it again", () => {
    // withPermission asks for its permission itself; withAuth knows of the account only.
    const told = [...naming(/\ballowed: /), ...naming(/\bwithPermission\(/)];
    const streaming = naming(/\bsseResponse\(/);
    expect(streaming.filter((file) => file.startsWith("app/")).length).toBeGreaterThan(3);
    expect(streaming.filter((file) => !told.includes(file))).toEqual([
      // A runner has no account: its stream ends with its own session.
      "app/api/runner/channel/route.ts",
      "lib/api/sse.ts",
      // A network's streams look at their right again themselves (check), and say why they end.
      "lib/networks/guarded-stream.ts",
    ]);
  });
});
