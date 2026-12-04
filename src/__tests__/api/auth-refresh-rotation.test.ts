import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };

  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  process.env.JWT_REFRESH_TTL = "7d";

  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  const { UserModel } = await import("@/lib/db/models/user");
  const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
  await UserModel.deleteMany({});
  await RefreshTokenModel.deleteMany({});

  const { createUser } = await import("@/lib/services/user.service");
  await createUser({
    username: "rotator",
    email: "rotator@test.com",
    password: "password123",
    roles: ["user"],
  });
});

async function login(remember: boolean) {
  const { POST } = await import("@/app/api/auth/login/route");
  const res = await POST(
    new Request("http://localhost:3000/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        usernameOrEmail: "rotator",
        password: "password123",
        remember,
      }),
    }) as never,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { refreshToken: string };
}

async function refresh(refreshToken: string) {
  const { POST } = await import("@/app/api/auth/refresh/route");
  return POST(
    new Request("http://localhost:3000/api/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    }) as never,
  );
}

/** The refresh_token Set-Cookie line of a response. */
function refreshCookie(res: Response): string {
  const line = res.headers
    .getSetCookie()
    .find((c) => c.startsWith("refresh_token="));
  expect(line).toBeDefined();
  return line!;
}

describe("refresh token rotation", () => {
  it("lets two simultaneous refreshes with the same token both succeed", async () => {
    const { refreshToken } = await login(true);

    const [a, b] = await Promise.all([
      refresh(refreshToken),
      refresh(refreshToken),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
  });

  it("accepts a just-rotated token again, for the request that was already in flight", async () => {
    const { refreshToken } = await login(true);

    expect((await refresh(refreshToken)).status).toBe(200);
    const second = await refresh(refreshToken);

    expect(second.status).toBe(200);
    expect((await second.json()).accessToken).toBeDefined();
  });

  it("rejects a rotated token once the reuse window has passed", async () => {
    const { refreshToken } = await login(true);
    expect((await refresh(refreshToken)).status).toBe(200);

    const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
    const { REFRESH_REUSE_GRACE_MS } = await import("@/lib/auth/refresh-rotation");
    await RefreshTokenModel.updateMany(
      { rotatedAt: { $exists: true } },
      { $set: { rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 1000) } },
    );

    expect((await refresh(refreshToken)).status).toBe(401);
  });

  it("rejects a token revoked by logout straight away", async () => {
    const { refreshToken } = await login(true);

    const { POST: logout } = await import("@/app/api/auth/logout/route");
    await logout(
      new Request("http://localhost:3000/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      }) as never,
    );

    expect((await refresh(refreshToken)).status).toBe(401);
  });

  it("stops accepting a rotated token as soon as it is logged out", async () => {
    const { refreshToken } = await login(true);
    expect((await refresh(refreshToken)).status).toBe(200);

    const { POST: logout } = await import("@/app/api/auth/logout/route");
    await logout(
      new Request("http://localhost:3000/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      }) as never,
    );

    expect((await refresh(refreshToken)).status).toBe(401);
  });
});

// A login starts a session: its refresh token, and every token that token is
// exchanged for. At any time a session has one token that can be exchanged.

/** The refresh token a response hands out. */
async function tokenOf(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { refreshToken: string }).refreshToken;
}

/** The id a refresh token is stored under. */
const jtiOf = (token: string): string =>
  (JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { jti: string }).jti;

async function logout(refreshToken: string) {
  const { POST } = await import("@/app/api/auth/logout/route");
  await POST(
    new Request("http://localhost:3000/api/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    }) as never,
  );
}

async function usableTokens(): Promise<number> {
  const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
  return RefreshTokenModel.countDocuments({ revoked: false });
}

/** Moves every exchange into the past, beyond the reuse window. */
async function letReuseWindowPass() {
  const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
  const { REFRESH_REUSE_GRACE_MS } = await import("@/lib/auth/refresh-rotation");
  await RefreshTokenModel.updateMany(
    { rotatedAt: { $exists: true } },
    { $set: { rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 1000) } },
  );
}

describe("a session's tokens", () => {
  it("gives a request that was already in flight the session's current token, not one of its own", async () => {
    // A token of its own would be a second way into the session that nobody
    // holds on purpose, and that a logout would not end.
    const { refreshToken } = await login(true);

    const first = await tokenOf(await refresh(refreshToken));
    const inFlight = await tokenOf(await refresh(refreshToken));

    expect(jtiOf(inFlight)).toBe(jtiOf(first));
    expect(await usableTokens()).toBe(1);
  });

  it("leaves one usable token after simultaneous refreshes", async () => {
    const { refreshToken } = await login(true);

    const [a, b, c] = await Promise.all([
      refresh(refreshToken),
      refresh(refreshToken),
      refresh(refreshToken),
    ]);

    const jtis = [jtiOf(await tokenOf(a)), jtiOf(await tokenOf(b)), jtiOf(await tokenOf(c))];
    expect(new Set(jtis).size).toBe(1);
    expect(await usableTokens()).toBe(1);
  });

  it("keeps working from the token a request in flight was given", async () => {
    const { refreshToken } = await login(true);
    await refresh(refreshToken);
    const inFlight = await tokenOf(await refresh(refreshToken));

    expect((await refresh(inFlight)).status).toBe(200);
  });

  it("is ended by a logout for everyone who got a token out of it", async () => {
    // Someone who copied the refresh token and exchanged it inside the reuse
    // window must not stay logged in when the user logs out.
    const { refreshToken } = await login(true);
    const users = await tokenOf(await refresh(refreshToken));
    const copied = await tokenOf(await refresh(refreshToken));

    await logout(users);

    expect((await refresh(copied)).status).toBe(401);
    expect((await refresh(users)).status).toBe(401);
    expect(await usableTokens()).toBe(0);
  });

  it("is ended when a token is presented long after it was exchanged", async () => {
    // The browser the session lives in has the successor by then: whoever
    // presents the old token got hold of a copy. Which of the two holders is
    // the user cannot be told, so both have to log in again.
    const { refreshToken } = await login(true);
    const current = await tokenOf(await refresh(refreshToken));
    await letReuseWindowPass();

    expect((await refresh(refreshToken)).status).toBe(401);

    expect((await refresh(current)).status).toBe(401);
    expect(await usableTokens()).toBe(0);
  });

  it("is not ended by a logout on another device", async () => {
    const here = await login(true);
    const there = await login(true);

    await logout(here.refreshToken);

    expect((await refresh(there.refreshToken)).status).toBe(200);
  });

  it("covers a login from before sessions were tracked", async () => {
    // Tokens issued by an older version carry no session id.
    const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
    const { refreshToken } = await login(true);
    await RefreshTokenModel.collection.updateMany({}, { $unset: { familyId: "" } });

    const next = await tokenOf(await refresh(refreshToken));
    const inFlight = await tokenOf(await refresh(refreshToken));
    expect(jtiOf(inFlight)).toBe(jtiOf(next));

    await logout(next);

    expect((await refresh(next)).status).toBe(401);
    expect((await refresh(refreshToken)).status).toBe(401);
    expect(await usableTokens()).toBe(0);
  });
});

// A refresh and a logout of the same session can run at the same moment (a
// request in flight while the user clicks "log out"). The logout wins: the
// session must not come out of it with a token that can still be exchanged.
describe("a logout while a refresh is under way", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is not undone by a refresh that had already taken the old token", async () => {
    const { UserModel } = await import("@/lib/db/models/user");
    const { rotateRefreshToken, revokeRefreshToken } = await import("@/lib/auth/refresh-rotation");
    const { refreshToken } = await login(true);

    // The logout happens after the refresh has retired the token and before
    // it has stored the successor (it looks the user up in between).
    const findById = UserModel.findById.bind(UserModel);
    vi.spyOn(UserModel, "findById").mockImplementationOnce((async (id: unknown) => {
      await revokeRefreshToken(refreshToken);
      return findById(id);
    }) as never);

    const result = await rotateRefreshToken(refreshToken);

    expect(result).toEqual({ ok: false, reason: "expired_or_revoked" });
    expect(await usableTokens()).toBe(0);
  });

  it("also ends a successor that was stored while the logout was being written", async () => {
    const { RefreshTokenModel } = await import("@/lib/db/models/refresh-token");
    const { revokeRefreshToken } = await import("@/lib/auth/refresh-rotation");
    const { refreshToken } = await login(true);
    const sessionId = jtiOf(refreshToken);
    const { userId } = (await RefreshTokenModel.findOne({ jti: sessionId }).lean())!;

    // A refresh stores its successor just after the logout's write has passed.
    const updateMany = RefreshTokenModel.updateMany.bind(RefreshTokenModel);
    vi.spyOn(RefreshTokenModel, "updateMany").mockImplementationOnce((async (
      ...args: Parameters<typeof updateMany>
    ) => {
      const written = await updateMany(...args);
      await RefreshTokenModel.create({
        userId,
        jti: "stored-during-logout",
        familyId: sessionId,
        expiresAt: new Date(Date.now() + 60_000),
        revoked: false,
      });
      return written;
    }) as never);

    await revokeRefreshToken(refreshToken);

    expect(await usableTokens()).toBe(0);
  });
});

describe("refresh cookie lifetime", () => {
  it("keeps a remembered login persistent across a refresh", async () => {
    const { refreshToken } = await login(true);
    const res = await refresh(refreshToken);

    expect(refreshCookie(res)).toMatch(/Max-Age=\d+/i);
    expect((await res.json()).persistent).toBe(true);
  });

  it("keeps a session-only login session-only across a refresh", async () => {
    const { refreshToken } = await login(false);
    const res = await refresh(refreshToken);

    expect(refreshCookie(res)).not.toMatch(/Max-Age/i);
    expect((await res.json()).persistent).toBe(false);
  });
});
