import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The browser's cookies, as the page sees them.
let cookieJar: Record<string, string> = {};
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name in cookieJar ? { name, value: cookieJar[name] } : undefined),
  }),
}));

// Like Next's own: redirect() does not return.
class Redirected extends Error {
  constructor(public to: string) {
    super(`redirect to ${to}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Redirected(to);
  },
}));

// The form itself is a client component; what is under test is who gets to see it.
vi.mock("@/app/(auth)/login/login-form", () => ({ LoginForm: () => null }));

let LoginPage: typeof import("@/app/(auth)/login/page").default;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let signAccessToken: typeof import("@/lib/auth/jwt").signAccessToken;
let mongo: MongoMemoryServer;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";

  LoginPage = (await import("@/app/(auth)/login/page")).default;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  signAccessToken = (await import("@/lib/auth/jwt")).signAccessToken;
  await (await import("@/lib/db/connection")).connectDB();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  cookieJar = {};
  await UserModel.deleteMany({});
});

async function signedInAs(userId: mongoose.Types.ObjectId) {
  cookieJar.access_token = (await signAccessToken(userId.toString(), [])).token;
}

describe("the login page", () => {
  it("sends someone who is already signed in to the dashboard", async () => {
    const user = await UserModel.create({
      username: "alex", email: "alex@test.com", passwordHash: "x", roles: [],
    });
    await signedInAs(user._id);

    await expect(LoginPage()).rejects.toMatchObject({ to: "/dashboard" });
  });

  it("shows the form to a visitor", async () => {
    await expect(LoginPage()).resolves.toBeTruthy();
  });

  it("shows the form when the token is not a valid login", async () => {
    cookieJar.access_token = "not-a-token";

    await expect(LoginPage()).resolves.toBeTruthy();
  });

  it("shows the form when the account behind the login was deleted", async () => {
    // The app's pages send such a login here. Sending it back to them would
    // bounce the browser between the two until the token expires.
    await signedInAs(new mongoose.Types.ObjectId());

    await expect(LoginPage()).resolves.toBeTruthy();
  });
});
