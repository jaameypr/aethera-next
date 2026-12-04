import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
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
