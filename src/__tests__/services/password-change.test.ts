import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { landing } from "../helpers/landing";

// Who changes a password proves the one it has. Hashing the new one takes a
// while, and an admin may give the account another one in between: what one
// does about a stolen password. Then the one that was proven is no longer the
// account's, and the new one must not be written over the admin's.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/services/smtp-module.service", () => ({
  sendPasswordResetMail: vi.fn(async () => ({ sent: false })),
}));

/** Runs while a new password of a password change is hashed. */
const whileHashing = vi.hoisted(() => ({ of: "", run: null as null | (() => Promise<void>) }));
vi.mock("@/lib/auth/password", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth/password")>();
  return {
    ...real,
    hashPassword: async (password: string) => {
      const hash = await real.hashPassword(password);
      if (password === whileHashing.of) await whileHashing.run?.();
      return hash;
    },
  };
});

const jar = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "access_token" && jar.token ? { value: jar.token } : undefined),
    set: () => {},
  }),
}));

const STOLEN = "stolen-password";
const THIEFS = "the-thiefs-password";
const CHANGED = { refusal: "CHANGED_MEANWHILE" };

let mongo: MongoMemoryServer;
let service: typeof import("@/lib/services/user.service");
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let compare: typeof import("@/lib/auth/password").comparePassword;
let changePasswordAction: typeof import("@/app/(app)/actions/profile").changePasswordAction;
let token: string;
let id: string;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-hmac-256";
  process.env.JWT_ISSUER = "aethera-test";
  process.env.JWT_ACCESS_TTL = "15m";
  await (await import("@/lib/db/connection")).connectDB();
  service = await import("@/lib/services/user.service");
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  compare = (await import("@/lib/auth/password")).comparePassword;
  changePasswordAction = (await import("@/app/(app)/actions/profile")).changePasswordAction;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  globalThis.aetheraMaintenance = { loaded: true, value: null };
  whileHashing.of = "";
  whileHashing.run = null;
  await UserModel.deleteMany({});
  const { user } = await service.createUser({ username: "alice", password: STOLEN });
  id = String(user._id);
  token = (await (await import("@/lib/auth/jwt")).signAccessToken(id, [])).token;
  jar.token = token;
});

const opens = async (password: string) => compare(password, (await UserModel.findById(id).lean())!.passwordHash);
const change = () => changePasswordAction({ currentPassword: STOLEN, newPassword: THIEFS });

async function overApi(data: { currentPassword: string; newPassword: string }): Promise<Response> {
  const { POST } = await import("@/app/api/users/[userId]/change-password/route");
  return POST(
    new NextRequest(`http://localhost/api/users/${id}/change-password`, {
      method: "POST",
      headers: { cookie: `access_token=${token}`, "content-type": "application/json" },
      body: JSON.stringify(data),
    }),
    { params: Promise.resolve({ userId: id }) },
  );
}

/** Lets `meanwhile` land while the new password is hashed. */
function meanwhile<T>(run: () => Promise<T>) {
  const { hold, landed } = landing("accounts", run);
  whileHashing.of = THIEFS;
  whileHashing.run = hold;
  return landed;
}

describe("changing one's password", () => {
  it("gives the account the new one", async () => {
    expect(await change()).toEqual({ success: true });
    expect(await opens(THIEFS)).toBe(true);
    expect(await opens(STOLEN)).toBe(false);
  });

  it("does not go over the one an admin gave the account meanwhile", async () => {
    const landed = meanwhile(() => service.resetPassword(id));
    expect(await change()).toEqual(CHANGED);
    expect(await opens((await landed()).tempPassword)).toBe(true);
    expect(await opens(THIEFS)).toBe(false);
  });

  it("changes nothing on an account disabled meanwhile", async () => {
    const landed = meanwhile(() => service.setEnabled(id, false));
    expect(await change()).toEqual(CHANGED);
    await landed();
    expect(await opens(STOLEN)).toBe(true);
  });

  it("says in a code that the current one is wrong, and no more of the account than that", async () => {
    const wrong = { currentPassword: "not-the-password", newPassword: THIEFS };
    expect(await changePasswordAction(wrong)).toEqual({ refusal: "WRONG_PASSWORD" });
    const response = await overApi(wrong);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Current password is incorrect", code: "WRONG_PASSWORD" });
    expect(await opens(STOLEN)).toBe(true);
  });

  it("by an admin for their own account sends no mail: the answer shows it, and nothing holds the answer up", async () => {
    const mail = vi.spyOn(await import("@/lib/services/smtp-module.service"), "sendPasswordResetMail").mockResolvedValue({ sent: true } as never);
    mail.mockClear();
    const own = await service.resetPassword(id, undefined, id.toUpperCase());
    expect(own.emailSent).toBe(false);
    expect(await opens(own.tempPassword)).toBe(true);
    expect(mail).not.toHaveBeenCalled();
    expect((await service.resetPassword(id, undefined, "65f0000000000000000000ff")).emailSent).toBe(true);
    expect(mail).toHaveBeenCalledTimes(1);
    mail.mockRestore();
  });

  it("answers the API with 409", async () => {
    const landed = meanwhile(() => service.resetPassword(id));
    const response = await overApi({ currentPassword: STOLEN, newPassword: THIEFS });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "CHANGED_MEANWHILE" });
    await landed();
  });

  it("is no version of the account an admin's change could take for the one it read", async () => {
    const before = (await UserModel.findById(id).lean())!.__v;
    await change();
    expect((await UserModel.findById(id).lean())!.__v).toBe((before ?? 0) + 1);
  });
});
