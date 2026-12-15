import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The first account, made at the panel's start from the .env. It is for a
// panel that has none: one made later would be a way in with a password
// nobody has thought of since.

let mongo: MongoMemoryServer;
let seed: typeof import("@/lib/db/seed").seed;
let UserModel: typeof import("@/lib/db/models/user").UserModel;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  seed = (await import("@/lib/db/seed")).seed;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await UserModel.deleteMany({});
  vi.stubEnv("ADMIN_PASSWORD", "from-the-env-file");
  vi.stubEnv("ADMIN_USERNAME", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const names = async () => (await UserModel.find().sort({ username: 1 }).lean()).map((user) => user.username);

describe("the first account", () => {
  it("is made in a panel without any, with every permission", async () => {
    await seed();
    expect(await names()).toEqual(["admin"]);
    expect((await UserModel.findOne().lean())!.roles).toEqual(["admin"]);
  });

  it("does not come back once it was deleted and another account is there", async () => {
    await seed();
    await UserModel.create({ username: "someone", email: "someone@test.local", passwordHash: "x" });
    await UserModel.deleteOne({ username: "admin" });
    await seed();
    expect(await names()).toEqual(["someone"]);
  });

  it("is not made next to the one the setup page made, whatever its name", async () => {
    await UserModel.create({ username: "owner", email: "owner@test.local", passwordHash: "x" });
    await seed();
    expect(await names()).toEqual(["owner"]);
  });

  it("is made once where the .env names it", async () => {
    vi.stubEnv("ADMIN_USERNAME", "boss");
    await seed();
    await seed();
    expect(await names()).toEqual(["boss"]);
  });

  it("is not made without a password", async () => {
    vi.stubEnv("ADMIN_PASSWORD", "");
    await seed();
    expect(await names()).toEqual([]);
  });
});
