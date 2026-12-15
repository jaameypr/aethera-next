import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { callRoute, makeUser, networkFixture, setUpNetworkDb } from "./fixture";

// Deleting an account (#57): one that owns a network stays, since nobody
// could take the network over (its key stays taken, its node runs on); one
// that is a member leaves its networks.

const ACTOR = "65f000000000000000000001";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/guards")>()),
  requirePermission: vi.fn(async () => ({ userId: "65f000000000000000000001", roles: [] })),
}));

setUpNetworkDb();

let users: typeof import("@/lib/services/user.service");
let userRoute: typeof import("@/app/api/users/[userId]/route");
let actions: typeof import("@/app/(app)/actions/admin");
let networks: typeof import("@/lib/networks/network.service");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;

beforeAll(async () => {
  users = await import("@/lib/services/user.service");
  userRoute = await import("@/app/api/users/[userId]/route");
  actions = await import("@/app/(app)/actions/admin");
  networks = await import("@/lib/networks/network.service");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
});

// Who deletes through the actions: an account that exists, and holds what the deleted ones do.
beforeEach(async () => {
  await UserModel.create({
    _id: ACTOR,
    username: "actor",
    email: "actor@test.com",
    passwordHash: "x",
    roles: [],
    permissions: [{ name: "*", allow: true }],
  });
});

const there = async (id: string) => !!(await UserModel.exists({ _id: id }));
const memberIds = async (id: string) => (await NetworkModel.findById(id).lean())!.members.map((m) => m.userId.toString());

describe("a network made while its owner's account is deleted", () => {
  it("is not there without an owner: either the account stays, or no network is made", async () => {
    const f = await networkFixture();
    const id = f.users.outsider;
    const { changingAccounts } = await import("@/lib/services/access-turns");
    const [made, gone] = await Promise.allSettled([networks.createNetwork("Beta", "beta", id), changingAccounts(() => users.deleteUser(id, ACTOR))]);
    expect([made.status, gone.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(await NetworkModel.countDocuments({ key: "beta" })).toBe((await there(id)) ? 1 : 0);
  });

  it("is not made for an account that is gone, and nothing is logged", async () => {
    const f = await networkFixture();
    await users.deleteUser(f.users.outsider, ACTOR);
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const before = await ProjectLogModel.countDocuments();
    await expect(networks.createNetwork("Beta", "beta", f.users.outsider)).rejects.toMatchObject({ statusCode: 401 });
    expect(await NetworkModel.countDocuments({ key: "beta" })).toBe(0);
    expect(await ProjectLogModel.countDocuments()).toBe(before);
  });
});

describe("deleting a user who owns networks", () => {
  it("is refused with 409 OWNS_NETWORKS and the networks' names, and keeps the user", async () => {
    const f = await networkFixture();
    await networks.createNetwork("alpha", "alpha", f.users.owner);
    for (const id of [f.users.owner, f.users.owner.toUpperCase()]) {
      await expect(users.deleteUser(id, ACTOR)).rejects.toMatchObject({
        statusCode: 409,
        code: "OWNS_NETWORKS",
        networks: ["alpha", "Lobby net"],
      });
    }
    expect(await there(f.users.owner)).toBe(true);
  });

  it("is answered by the users API with the names", async () => {
    const f = await networkFixture();
    const admin = await makeUser("useradmin", [{ name: "admin.users", allow: true }]);
    const res = await callRoute(userRoute.DELETE, { method: "DELETE", user: admin, params: { userId: f.users.owner } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "OWNS_NETWORKS", networks: ["Lobby net"] });
    expect(await there(f.users.owner)).toBe(true);
  });

  it("is answered by the action with the names: Next hides a thrown error's text from the page", async () => {
    const f = await networkFixture();
    expect(await actions.deleteUserAction(f.users.owner)).toEqual({ ownedNetworks: ["Lobby net"] });
    expect(await there(f.users.owner)).toBe(true);
  });
});

describe("an id that is none", () => {
  // A server action takes whatever it is sent. Mongo reads an object as a
  // question: {"$ne": null} would stand for the first user it finds.
  const NONE: [string, unknown][] = [
    ["a question to the database", { $ne: null }],
    ["any text", "nope"],
    ["a text of twelve characters", "aaaaaaaaaaaa"],
    ["nothing", undefined],
    ["a list", [new mongoose.Types.ObjectId().toString()]],
  ];

  it.each(NONE)("deletes nobody and touches no network: %s", async (_what, id) => {
    const f = await networkFixture();
    const before = await UserModel.countDocuments();
    await expect(users.deleteUser(id as string, ACTOR)).rejects.toMatchObject({ statusCode: 400 });
    await expect(actions.deleteUserAction(id as string)).rejects.toThrow("Invalid user id");
    expect(await UserModel.countDocuments()).toBe(before);
    expect(await memberIds(f.id)).toHaveLength(3);
  });

  it.each(NONE)("is never taken for an account without networks: %s", async (_what, id) => {
    const removal = await import("@/lib/networks/account-removal");
    const f = await networkFixture();
    await expect(removal.assertOwnsNoNetwork(id as string)).rejects.toMatchObject({ statusCode: 400 });
    await expect(removal.leaveAllNetworks(id as string, "x", ACTOR)).rejects.toMatchObject({ statusCode: 400 });
    expect(await memberIds(f.id)).toHaveLength(3);
  });

  it("is 400 from the users API", async () => {
    const admin = await makeUser("useradmin", [{ name: "admin.users", allow: true }]);
    const res = await callRoute(userRoute.DELETE, { method: "DELETE", user: admin, params: { userId: "nope" } });
    expect(res.status).toBe(400);
    expect(await there(admin)).toBe(true);
  });
});

describe("deleting a member", () => {
  it("does all of it for an id in upper case", async () => {
    const f = await networkFixture();
    await users.deleteUser(f.users.viewer.toUpperCase(), ACTOR);
    expect(await there(f.users.viewer)).toBe(false);
    expect(await memberIds(f.id)).toEqual([f.users.admin, f.users.manager]);
  });

  it("takes them out of every network, and only them", async () => {
    const f = await networkFixture();
    const other = await networkFixture();
    await NetworkModel.updateOne({ _id: other.id }, { $push: { members: { userId: f.users.viewer, role: "admin", addedAt: new Date() } } });
    await users.deleteUser(f.users.viewer, ACTOR);
    expect(await there(f.users.viewer)).toBe(false);
    expect(await memberIds(f.id)).toEqual([f.users.admin, f.users.manager]);
    expect(await memberIds(other.id)).toEqual([other.users.admin, other.users.manager, other.users.viewer]);
  });

  it("is in the log of each of those networks, with who deleted the account", async () => {
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const f = await networkFixture();
    const other = await networkFixture();
    await NetworkModel.updateOne({ _id: other.id }, { $push: { members: { userId: f.users.viewer, role: "admin", addedAt: new Date() } } });
    const username = (await UserModel.findById(f.users.viewer).lean())!.username;
    await actions.deleteUserAction(f.users.viewer);
    const entries = await ProjectLogModel.find({ action: "NETWORK_MEMBER_REMOVED" }).sort({ _id: 1 }).lean();
    expect(entries.map((e) => [e.projectKey, e.actor.toString(), e.details.member, e.details.memberId, e.details.role])).toEqual([
      [`_network:${f.id}`, ACTOR, username, f.users.viewer, "viewer"],
      [`_network:${other.id}`, ACTOR, username, f.users.viewer, "admin"],
    ]);
  });

  it("goes as before for a user in no network", async () => {
    const f = await networkFixture();
    expect(await actions.deleteUserAction(f.users.outsider)).toBeUndefined();
    expect(await there(f.users.outsider)).toBe(false);
    expect(await memberIds(f.id)).toHaveLength(3);
  });
});
