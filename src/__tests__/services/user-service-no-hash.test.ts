import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

// The users the service hands out go to the users page, its server actions
// and the user API, and from there to a browser. A password hash is not part
// of them: it stays in the database, where only the login and the password
// changes read it.

vi.mock("@/lib/services/smtp-module.service", () => ({
  sendPasswordResetMail: vi.fn(async () => ({ sent: false })),
}));

let mongo: MongoMemoryServer;
let service: typeof import("@/lib/services/user.service");
let UserModel: typeof import("@/lib/db/models/user").UserModel;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  service = await import("@/lib/services/user.service");
  UserModel = (await import("@/lib/db/models/user")).UserModel;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await UserModel.deleteMany({});
});

const hashIn = (value: unknown) => JSON.stringify(value).includes("passwordHash");

describe("the users the service hands out", () => {
  it("carry no password hash, while the database keeps it", async () => {
    const created = await service.createUser({ username: "Alice", email: "alice@example.com", password: "s3cret-pass" });
    expect(hashIn(created.user)).toBe(false);
    expect(created.user).toMatchObject({ username: "alice", email: "alice@example.com" });

    const id = String(created.user._id);
    const invited = await service.createUser({ username: "bob" });
    expect(hashIn(invited.user)).toBe(false);
    expect(invited.tempPassword).toBeTruthy();

    const all = await service.listAllUsers();
    expect(all).toHaveLength(2);
    expect(hashIn(all)).toBe(false);

    const one = await service.getUserById(id);
    expect(one?.username).toBe("alice");
    expect(hashIn(one)).toBe(false);

    const found = await service.getByUsernameOrEmail("ALICE@example.com");
    expect(found?.username).toBe("alice");
    expect(hashIn(found)).toBe(false);

    const updated = await service.updateUser(id, { enabled: false });
    expect(updated?.enabled).toBe(false);
    expect(hashIn(updated)).toBe(false);

    // The login still finds it, and the password can still be changed (once it is enabled again).
    await service.setEnabled(id, true);
    const stored = await UserModel.findById(id).lean();
    expect(stored?.passwordHash).toMatch(/^\$2/);
    await service.changePassword(id, { currentPassword: "s3cret-pass", newPassword: "an0ther-pass" });
    const changed = await UserModel.findById(id).lean();
    expect(changed?.passwordHash).not.toBe(stored?.passwordHash);
  });
});
