import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";
import type { ProjectLogAction } from "@/lib/db/models/project-log";

// A network's members are added, given another role and removed, each with
// one entry in the network's log. The owner is not a member and cannot be
// made one; a user is a member once.

setUpNetworkDb();

afterEach(() => {
  vi.restoreAllMocks();
});

let access: typeof import("@/lib/networks/network-access");
let members: typeof import("@/lib/networks/members.service");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;

beforeAll(async () => {
  access = await import("@/lib/networks/network-access");
  members = await import("@/lib/networks/members.service");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
});

async function refusal(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return { status: err.statusCode, code: err.code };
    throw err;
  }
  return { status: 0 };
}

/** The fixture, and the admin's access to it (who changes the members). */
async function setUp(): Promise<{ f: NetworkFixture; a: import("@/lib/networks/network-access").NetworkAccess }> {
  const f = await networkFixture();
  const a = await access.resolveNetworkAccess(f.key, f.users.admin);
  return { f, a: a! };
}

const username = async (id: string) => (await UserModel.findById(id).lean())!.username;
const entries = (f: NetworkFixture, action: ProjectLogAction) =>
  ProjectLogModel.find({ projectKey: `_network:${f.id}`, action }).lean();

describe("the member list", () => {
  it("names the owner apart, and each member with its username, role and when it was added", async () => {
    const { f } = await setUp();
    const list = await members.listNetworkMembers(f.id);
    expect(list.owner).toEqual({ userId: f.users.owner, username: await username(f.users.owner) });
    expect(list.members.map((m) => [m.userId, m.role])).toEqual(
      expect.arrayContaining([
        [f.users.admin, "admin"],
        [f.users.manager, "manager"],
        [f.users.viewer, "viewer"],
      ]),
    );
    expect(list.members).toHaveLength(3);
    for (const m of list.members) {
      expect(m.username).toBe(await username(m.userId));
      expect(Number.isNaN(Date.parse(m.addedAt))).toBe(false);
    }
  });
});

describe("adding a member", () => {
  it("adds an outsider as a viewer, with one entry in the network's log", async () => {
    const { f, a } = await setUp();
    const row = await members.addNetworkMember(a, f.users.admin, f.users.outsider, "viewer");
    expect(row).toMatchObject({ userId: f.users.outsider, username: await username(f.users.outsider), role: "viewer" });
    const list = await members.listNetworkMembers(f.id);
    expect(list.members.find((m) => m.userId === f.users.outsider)).toMatchObject({
      username: await username(f.users.outsider),
      role: "viewer",
    });
    const logged = await entries(f, "NETWORK_MEMBER_ADDED");
    expect(logged).toHaveLength(1);
    expect(logged[0].actor.toString()).toBe(f.users.admin);
    expect(logged[0].details).toEqual({
      networkId: f.id,
      networkKey: f.key,
      networkName: "Lobby net",
      member: await username(f.users.outsider),
      memberId: f.users.outsider,
      role: "viewer",
    });
    expect((await access.resolveNetworkAccess(f.key, f.users.outsider))?.role).toBe("viewer");
  });

  it("refuses the owner with 409 IS_OWNER", async () => {
    const { f, a } = await setUp();
    expect(await refusal(members.addNetworkMember(a, f.users.admin, f.users.owner, "admin"))).toEqual({
      status: 409,
      code: "IS_OWNER",
    });
  });

  it("refuses a member again with 409 ALREADY_MEMBER", async () => {
    const { f, a } = await setUp();
    expect(await refusal(members.addNetworkMember(a, f.users.admin, f.users.admin, "viewer"))).toEqual({
      status: 409,
      code: "ALREADY_MEMBER",
    });
    expect(await entries(f, "NETWORK_MEMBER_ADDED")).toHaveLength(0);
  });

  it("refuses the role owner, and any other role it does not know, with 400 BAD_ROLE", async () => {
    const { f, a } = await setUp();
    for (const role of ["owner", "Admin", "", null, 1]) {
      expect(await refusal(members.addNetworkMember(a, f.users.admin, f.users.outsider, role))).toEqual({
        status: 400,
        code: "BAD_ROLE",
      });
    }
  });

  it("refuses what is not a user id with 400 BAD_USER, and a user who is not there with 404 USER_NOT_FOUND", async () => {
    const { f, a } = await setUp();
    for (const userId of ["nope", "", null, 5, { $ne: null }]) {
      expect(await refusal(members.addNetworkMember(a, f.users.admin, userId, "viewer"))).toEqual({
        status: 400,
        code: "BAD_USER",
      });
    }
    expect(
      await refusal(members.addNetworkMember(a, f.users.admin, new mongoose.Types.ObjectId().toString(), "viewer")),
    ).toEqual({ status: 404, code: "USER_NOT_FOUND" });
  });

  it("adds a user once when two adds run at the same time", async () => {
    const { f, a } = await setUp();
    const results = await Promise.allSettled([
      members.addNetworkMember(a, f.users.admin, f.users.outsider, "viewer"),
      members.addNetworkMember(a, f.users.admin, f.users.outsider, "manager"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as HttpError).statusCode).toBe(409);
    const doc = await NetworkModel.findById(f.id).lean();
    expect(doc!.members.filter((m) => m.userId.toString() === f.users.outsider)).toHaveLength(1);
    expect(await entries(f, "NETWORK_MEMBER_ADDED")).toHaveLength(1);
  });
});

describe("changing a member's role", () => {
  it("logs NETWORK_MEMBER_ROLE_CHANGED with the old and the new role", async () => {
    const { f, a } = await setUp();
    const row = await members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "manager");
    expect(row).toMatchObject({ userId: f.users.viewer, role: "manager" });
    const logged = await entries(f, "NETWORK_MEMBER_ROLE_CHANGED");
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ memberId: f.users.viewer, from: "viewer", to: "manager", role: "manager" });
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("manager");
  });

  it("writes no entry for the same role", async () => {
    const { f, a } = await setUp();
    await members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "viewer");
    expect(await entries(f, "NETWORK_MEMBER_ROLE_CHANGED")).toHaveLength(0);
  });

  it("refuses a role it does not know with 400 BAD_ROLE, and one who is not a member with 404 NOT_MEMBER", async () => {
    const { f, a } = await setUp();
    expect(await refusal(members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "owner"))).toEqual({
      status: 400,
      code: "BAD_ROLE",
    });
    for (const who of [f.users.outsider, f.users.owner, "nope"]) {
      expect(await refusal(members.setNetworkMemberRole(a, f.users.admin, who, "viewer"))).toEqual({
        status: 404,
        code: "NOT_MEMBER",
      });
    }
  });

  it("lets an admin change another admin, and themselves", async () => {
    const { f, a } = await setUp();
    await members.addNetworkMember(a, f.users.admin, f.users.outsider, "admin");
    await members.setNetworkMemberRole(a, f.users.admin, f.users.outsider, "viewer");
    await members.setNetworkMemberRole(a, f.users.admin, f.users.admin, "manager");
    expect((await access.resolveNetworkAccess(f.key, f.users.admin))?.role).toBe("manager");
  });
});

describe("removing a member", () => {
  it("refuses one who is not a member with 404 NOT_MEMBER", async () => {
    const { f, a } = await setUp();
    for (const who of [f.users.outsider, f.users.owner, "nope"]) {
      expect(await refusal(members.removeNetworkMember(a, f.users.admin, who))).toEqual({
        status: 404,
        code: "NOT_MEMBER",
      });
    }
    expect(await entries(f, "NETWORK_MEMBER_REMOVED")).toHaveLength(0);
  });

  it("takes the network away from the member, with one entry", async () => {
    const { f, a } = await setUp();
    await members.removeNetworkMember(a, f.users.admin, f.users.viewer);
    expect(await access.resolveNetworkAccess(f.key, f.users.viewer)).toBeNull();
    const logged = await entries(f, "NETWORK_MEMBER_REMOVED");
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ memberId: f.users.viewer, member: await username(f.users.viewer), role: "viewer" });
  });

  it("lets an admin remove themselves", async () => {
    const { f, a } = await setUp();
    await members.removeNetworkMember(a, f.users.admin, f.users.admin);
    expect(await access.resolveNetworkAccess(f.key, f.users.admin)).toBeNull();
  });

  it("changes only the network it was asked about", async () => {
    const { f, a } = await setUp();
    const other = await networkFixture();
    await NetworkModel.updateOne(
      { _id: other.id },
      { $push: { members: { userId: new mongoose.Types.ObjectId(f.users.viewer), role: "viewer", addedAt: new Date() } } },
    );
    await members.removeNetworkMember(a, f.users.admin, f.users.viewer);
    expect((await access.resolveNetworkAccess(other.key, f.users.viewer))?.role).toBe("viewer");
  });
});

describe("a user id in upper-case hex", () => {
  // Mongo casts it to the same ObjectId as its lower-case text: it is the
  // same user, and every entry names the user by the canonical id.
  const upper = (id: string) => id.toUpperCase();

  it("adds the same user once, with its entry under the canonical id", async () => {
    const { f, a } = await setUp();
    const row = await members.addNetworkMember(a, f.users.admin, upper(f.users.outsider), "viewer");
    expect(row).toMatchObject({ userId: f.users.outsider, username: await username(f.users.outsider), role: "viewer" });
    const logged = await entries(f, "NETWORK_MEMBER_ADDED");
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ memberId: f.users.outsider, member: await username(f.users.outsider) });
    for (const again of [f.users.outsider, upper(f.users.outsider)]) {
      expect(await refusal(members.addNetworkMember(a, f.users.admin, again, "manager"))).toEqual({
        status: 409,
        code: "ALREADY_MEMBER",
      });
    }
    expect(await entries(f, "NETWORK_MEMBER_ADDED")).toHaveLength(1);
  });

  it("is the owner still: 409 IS_OWNER, and no entry", async () => {
    const { f, a } = await setUp();
    expect(await refusal(members.addNetworkMember(a, f.users.admin, upper(f.users.owner), "admin"))).toEqual({
      status: 409,
      code: "IS_OWNER",
    });
    expect(await entries(f, "NETWORK_MEMBER_ADDED")).toHaveLength(0);
    expect((await access.resolveNetworkAccess(f.key, f.users.owner))?.role).toBe("owner");
  });

  it("changes the member's role, with its entry", async () => {
    const { f, a } = await setUp();
    const row = await members.setNetworkMemberRole(a, f.users.admin, upper(f.users.viewer), "manager");
    expect(row).toMatchObject({ userId: f.users.viewer, username: await username(f.users.viewer), role: "manager" });
    const logged = await entries(f, "NETWORK_MEMBER_ROLE_CHANGED");
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ memberId: f.users.viewer, from: "viewer", to: "manager" });
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("manager");
  });

  it("keeps the same role without an entry", async () => {
    const { f, a } = await setUp();
    const row = await members.setNetworkMemberRole(a, f.users.admin, upper(f.users.viewer), "viewer");
    expect(row).toMatchObject({ userId: f.users.viewer, role: "viewer" });
    expect(await entries(f, "NETWORK_MEMBER_ROLE_CHANGED")).toHaveLength(0);
  });

  it("removes the member, with its entry", async () => {
    const { f, a } = await setUp();
    await members.removeNetworkMember(a, f.users.admin, upper(f.users.viewer));
    expect(await access.resolveNetworkAccess(f.key, f.users.viewer)).toBeNull();
    const logged = await entries(f, "NETWORK_MEMBER_REMOVED");
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ memberId: f.users.viewer, member: await username(f.users.viewer), role: "viewer" });
  });

  it("does not make the owner a member to change or remove", async () => {
    const { f, a } = await setUp();
    expect(await refusal(members.setNetworkMemberRole(a, f.users.admin, upper(f.users.owner), "viewer"))).toEqual({
      status: 404,
      code: "NOT_MEMBER",
    });
    expect(await refusal(members.removeNetworkMember(a, f.users.admin, upper(f.users.owner)))).toEqual({
      status: 404,
      code: "NOT_MEMBER",
    });
    expect(await ProjectLogModel.countDocuments({ projectKey: `_network:${f.id}`, action: /^NETWORK_MEMBER_/ })).toBe(0);
  });

  it("gives the same access, by the same role", async () => {
    const f = await networkFixture();
    for (const who of ["owner", "admin", "manager", "viewer"] as const) {
      const mine = await access.resolveNetworkAccess(f.key, upper(f.users[who]));
      expect(mine?.role).toBe(who);
    }
    expect(await access.resolveNetworkAccess(f.key, upper(f.users.outsider))).toBeNull();
    expect(await access.resolveNetworkAccess(f.key, upper(f.users.superadmin))).toBeNull();
    expect((await access.networksOpenTo(upper(f.users.viewer))).map((n) => n.role)).toEqual(["viewer"]);
    expect(await access.hasAnyNetwork(upper(f.users.manager))).toBe(true);
  });
});

describe("no member change without its entry", () => {
  const logDown = () => vi.spyOn(ProjectLogModel, "create").mockRejectedValueOnce(new Error("database down"));

  it("adds no one when the entry cannot be written", async () => {
    const { f, a } = await setUp();
    logDown();
    await expect(members.addNetworkMember(a, f.users.admin, f.users.outsider, "viewer")).rejects.toThrow("database down");
    expect(await access.resolveNetworkAccess(f.key, f.users.outsider)).toBeNull();
  });

  it("changes no role when the entry cannot be written", async () => {
    const { f, a } = await setUp();
    logDown();
    await expect(members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "admin")).rejects.toThrow("database down");
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("viewer");
  });

  it("removes no one when the entry cannot be written", async () => {
    const { f, a } = await setUp();
    logDown();
    await expect(members.removeNetworkMember(a, f.users.admin, f.users.viewer)).rejects.toThrow("database down");
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("viewer");
  });

  /** Lets another change to the viewer happen between the read and the write. */
  function raceWith(f: NetworkFixture, role: string) {
    const real = NetworkModel.updateOne.bind(NetworkModel);
    vi.spyOn(NetworkModel, "updateOne").mockImplementationOnce(((filter: any, update: any, options: any) =>
      (async () => {
        await mongoose.connection.db!.collection("networks").updateOne(
          { _id: new mongoose.Types.ObjectId(f.id), "members.userId": new mongoose.Types.ObjectId(f.users.viewer) },
          { $set: { "members.$.role": role } },
        );
        return real(filter, update, options);
      })()) as any);
  }

  it("answers 409 MEMBER_CHANGED to a role change that came second, and takes its entry back", async () => {
    const { f, a } = await setUp();
    raceWith(f, "admin");
    expect(await refusal(members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "manager"))).toEqual({
      status: 409,
      code: "MEMBER_CHANGED",
    });
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("admin");
    expect(await entries(f, "NETWORK_MEMBER_ROLE_CHANGED")).toHaveLength(0);
  });

  it("answers 409 MEMBER_CHANGED to a removal that came second, and takes its entry back", async () => {
    const { f, a } = await setUp();
    raceWith(f, "admin");
    expect(await refusal(members.removeNetworkMember(a, f.users.admin, f.users.viewer))).toEqual({
      status: 409,
      code: "MEMBER_CHANGED",
    });
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("admin");
    expect(await entries(f, "NETWORK_MEMBER_REMOVED")).toHaveLength(0);
  });

  it("keeps the entry when the write fails without saying whether it happened", async () => {
    const { f, a } = await setUp();
    vi.spyOn(NetworkModel, "updateOne").mockRejectedValueOnce(new Error("connection reset"));
    await expect(members.removeNetworkMember(a, f.users.admin, f.users.viewer)).rejects.toThrow("connection reset");
    const kept = await entries(f, "NETWORK_MEMBER_REMOVED");
    expect(kept).toHaveLength(1);
    expect(kept[0].details).toMatchObject({ memberId: f.users.viewer, result: "unknown" });
  });
});
