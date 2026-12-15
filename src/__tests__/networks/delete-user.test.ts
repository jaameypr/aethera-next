import { describe, it, expect, beforeAll, vi } from "vitest";
import { callRoute, makeUser, networkFixture, setUpNetworkDb } from "./fixture";

// Deleting an account (#57): one that owns a network stays, since nobody
// could take the network over (its key stays taken, its node runs on); one
// that is a member leaves its networks.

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

const there = async (id: string) => !!(await UserModel.exists({ _id: id }));
const memberIds = async (id: string) => (await NetworkModel.findById(id).lean())!.members.map((m) => m.userId.toString());

describe("deleting a user who owns networks", () => {
  it("is refused with 409 OWNS_NETWORKS and the networks' names, and keeps the user", async () => {
    const f = await networkFixture();
    await networks.createNetwork("alpha", "alpha", f.users.owner);
    for (const id of [f.users.owner, f.users.owner.toUpperCase()]) {
      await expect(users.deleteUser(id)).rejects.toMatchObject({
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

describe("deleting a member", () => {
  it("takes them out of every network, and only them", async () => {
    const f = await networkFixture();
    const other = await networkFixture();
    await NetworkModel.updateOne({ _id: other.id }, { $push: { members: { userId: f.users.viewer, role: "admin", addedAt: new Date() } } });
    await users.deleteUser(f.users.viewer);
    expect(await there(f.users.viewer)).toBe(false);
    expect(await memberIds(f.id)).toEqual([f.users.admin, f.users.manager]);
    expect(await memberIds(other.id)).toEqual([other.users.admin, other.users.manager, other.users.viewer]);
  });

  it("goes as before for a user in no network", async () => {
    const f = await networkFixture();
    expect(await actions.deleteUserAction(f.users.outsider)).toBeUndefined();
    expect(await there(f.users.outsider)).toBe(false);
    expect(await memberIds(f.id)).toHaveLength(3);
  });
});
