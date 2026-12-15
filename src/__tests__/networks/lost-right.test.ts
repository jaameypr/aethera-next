import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { callRoute, makeUser, networkFixture, setUpNetworkDb, type NetworkFixture } from "./fixture";

// A route checks the actor's right once, and the change comes a moment
// later. Who was removed, demoted or closed out in between changes nothing:
// the right is part of each write's filter. Otherwise a removed admin whose
// requests are still under way could put themselves back.

setUpNetworkDb();

type Access = import("@/lib/networks/network-access").NetworkAccess;

let access: typeof import("@/lib/networks/network-access");
let members: typeof import("@/lib/networks/members.service");
let networks: typeof import("@/lib/networks/network.service");
let NetworkModel: typeof import("@/lib/db/models/network").NetworkModel;
let ProjectLogModel: typeof import("@/lib/db/models/project-log").ProjectLogModel;
let InstallTokenModel: typeof import("@/lib/db/models/install-token").InstallTokenModel;
let UserModel: typeof import("@/lib/db/models/user").UserModel;

beforeAll(async () => {
  access = await import("@/lib/networks/network-access");
  members = await import("@/lib/networks/members.service");
  networks = await import("@/lib/networks/network.service");
  NetworkModel = (await import("@/lib/db/models/network")).NetworkModel;
  ProjectLogModel = (await import("@/lib/db/models/project-log")).ProjectLogModel;
  InstallTokenModel = (await import("@/lib/db/models/install-token")).InstallTokenModel;
  UserModel = (await import("@/lib/db/models/user")).UserModel;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const oid = (id: string) => new mongoose.Types.ObjectId(id);

async function refusal(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpError) return { status: err.statusCode, code: err.code };
    throw err;
  }
  return { status: 0 };
}

/** Straight into the record: the owner takes the admin out of the network. */
const takeOut = (f: NetworkFixture, who: string) =>
  mongoose.connection.db!.collection("networks").updateOne(
    { _id: oid(f.id) },
    { $pull: { members: { userId: oid(who) } } } as never,
  );

/** Straight into the record: the owner makes the admin a viewer. */
const demote = (f: NetworkFixture, who: string) =>
  mongoose.connection.db!.collection("networks").updateOne(
    { _id: oid(f.id), "members.userId": oid(who) },
    { $set: { "members.$.role": "viewer" } },
  );

/** Lets `first` happen between the service's read and its write. */
function beforeTheWrite(first: () => Promise<unknown>) {
  const real = NetworkModel.updateOne.bind(NetworkModel);
  vi.spyOn(NetworkModel, "updateOne").mockImplementationOnce(((filter: any, update: any, options: any) =>
    (async () => {
      await first();
      return real(filter, update, options);
    })()) as any);
}

const roles = async (f: NetworkFixture) =>
  Object.fromEntries((await members.listNetworkMembers(f.id)).members.map((m) => [m.userId, m.role]));
const entries = (f: NetworkFixture) =>
  ProjectLogModel.countDocuments({ projectKey: `_network:${f.id}`, action: { $ne: "NETWORK_CREATED" } });

const LOST = [
  { how: "removed", lose: takeOut, answer: { status: 404, code: "NETWORK_NOT_FOUND" } },
  { how: "demoted", lose: demote, answer: { status: 403, code: "NETWORK_FORBIDDEN" } },
] as const;

/** Every change an admin makes, as one who holds an access from before would ask for it. */
const changes = (f: NetworkFixture, a: Access): Record<string, () => Promise<unknown>> => ({
  "add an outsider as admin": () => members.addNetworkMember(a, f.users.admin, f.users.outsider, "admin"),
  "change a role": () => members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "admin"),
  "remove a member": () => members.removeNetworkMember(a, f.users.admin, f.users.viewer),
  "rename the network": () => networks.updateNetwork(a.id, f.users.admin, { name: "Mine" }),
});

describe.each(LOST)("an admin who was $how", ({ lose, answer }) => {
  it.each(["add an outsider as admin", "change a role", "remove a member", "rename the network"])(
    "cannot %s with an access from before",
    async (what) => {
      const f = await networkFixture();
      const a = (await access.resolveNetworkAccess(f.key, f.users.admin))!;
      await lose(f, f.users.admin);
      const before = await roles(f);
      expect(await refusal(changes(f, a)[what]())).toEqual(answer);
      expect(await roles(f)).toEqual(before);
      expect((await NetworkModel.findById(f.id).lean())?.name).toBe("Lobby net");
      expect(await entries(f)).toBe(0);
    },
  );

  it.each(["add an outsider as admin", "change a role", "remove a member", "rename the network"])(
    "cannot %s when it happens between the read and the write",
    async (what) => {
      const f = await networkFixture();
      const a = (await access.resolveNetworkAccess(f.key, f.users.admin))!;
      beforeTheWrite(() => lose(f, f.users.admin));
      expect(await refusal(changes(f, a)[what]())).toEqual(answer);
      const after = await roles(f);
      expect(after[f.users.viewer]).toBe("viewer");
      expect(after[f.users.outsider]).toBeUndefined();
      expect(after[f.users.admin]).toBe(answer.status === 404 ? undefined : "viewer");
      expect((await NetworkModel.findById(f.id).lean())?.name).toBe("Lobby net");
      expect(await entries(f)).toBe(0);
    },
  );
});

describe("a removed or demoted admin", () => {
  it("cannot put themselves back: not added again, and not made admin again", async () => {
    const f = await networkFixture();
    const a = (await access.resolveNetworkAccess(f.key, f.users.admin))!;
    await demote(f, f.users.admin);
    expect(await refusal(members.setNetworkMemberRole(a, f.users.admin, f.users.admin, "admin"))).toEqual({
      status: 403,
      code: "NETWORK_FORBIDDEN",
    });
    await takeOut(f, f.users.admin);
    expect(await refusal(members.addNetworkMember(a, f.users.admin, f.users.admin, "admin"))).toEqual({
      status: 404,
      code: "NETWORK_NOT_FOUND",
    });
    expect(await access.resolveNetworkAccess(f.key, f.users.admin)).toBeNull();
    expect(await entries(f)).toBe(0);
  });

  it("is told about their own right first, not who is a member", async () => {
    const f = await networkFixture();
    const a = (await access.resolveNetworkAccess(f.key, f.users.admin))!;
    await takeOut(f, f.users.admin);
    for (const who of [f.users.viewer, f.users.owner]) {
      expect((await refusal(members.addNetworkMember(a, f.users.admin, who, "viewer"))).status).toBe(404);
    }
    expect(await refusal(members.removeNetworkMember(a, f.users.admin, f.users.outsider))).toEqual({
      status: 404,
      code: "NETWORK_NOT_FOUND",
    });
    expect(await refusal(members.setNetworkMemberRole(a, f.users.admin, f.users.viewer, "viewer"))).toEqual({
      status: 404,
      code: "NETWORK_NOT_FOUND",
    });
  });
});

describe("a role change", () => {
  it.each(["viewer", "manager"] as const)("changes the %s's row, never the one of who asked", async (who) => {
    const f = await networkFixture();
    const a = (await access.resolveNetworkAccess(f.key, f.users.admin))!;
    // The one who asks is listed after the member, too.
    await takeOut(f, f.users.admin);
    await mongoose.connection.db!.collection("networks").updateOne(
      { _id: oid(f.id) },
      { $push: { members: { userId: oid(f.users.admin), role: "admin", addedAt: new Date() } } } as never,
    );
    await members.setNetworkMemberRole(a, f.users.admin, f.users[who], "admin");
    expect(await roles(f)).toEqual({
      [f.users.admin]: "admin",
      [f.users.manager]: who === "manager" ? "admin" : "manager",
      [f.users.viewer]: who === "viewer" ? "admin" : "viewer",
    });
  });
});

describe("a closed account", () => {
  const close = {
    disabled: (id: string) => UserModel.updateOne({ _id: id }, { $set: { enabled: false } }),
    deleted: (id: string) => UserModel.deleteOne({ _id: id }),
  };

  it.each(["disabled", "deleted"] as const)("has no access when it is %s, as owner or as member", async (how) => {
    const f = await networkFixture();
    for (const who of [f.users.owner, f.users.admin]) {
      await close[how](who);
      expect(await access.resolveNetworkAccess(f.key, who)).toBeNull();
      expect(await access.networksOpenTo(who)).toEqual([]);
      expect(await access.hasAnyNetwork(who)).toBe(false);
    }
    expect((await access.resolveNetworkAccess(f.key, f.users.manager))?.role).toBe("manager");
  });

  it("is open when its record has no `enabled` field", async () => {
    const f = await networkFixture();
    await mongoose.connection.db!.collection("users").updateOne({ _id: oid(f.users.viewer) }, { $unset: { enabled: "" } });
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("viewer");
  });

  it("gets 401 from the network routes while its session still runs", async () => {
    const f = await networkFixture();
    const list = await import("@/app/api/networks/route");
    const one = await import("@/app/api/networks/[key]/route");
    const memberList = await import("@/app/api/networks/[key]/members/route");
    const creator = await makeUser("creator", [{ name: "networks.create", allow: true }]);
    await close.disabled(f.users.admin);
    await close.disabled(creator);
    const params = { key: f.key };
    const body = { userId: f.users.outsider, role: "admin" };
    expect((await callRoute(one.GET, { method: "GET", user: f.users.admin, params })).status).toBe(401);
    expect((await callRoute(memberList.POST, { method: "POST", user: f.users.admin, params, body })).status).toBe(401);
    expect((await callRoute(list.GET, { method: "GET", user: f.users.admin })).status).toBe(401);
    expect((await callRoute(list.POST, { method: "POST", user: creator, body: { name: "New", key: "new-net" } })).status).toBe(401);
    expect(await NetworkModel.countDocuments({})).toBe(1);
    expect((await roles(f))[f.users.outsider]).toBeUndefined();
  });
});

describe("removing a member", () => {
  it("ends the install tokens the member made for this network, and no others", async () => {
    const f = await networkFixture();
    const other = await networks.createNetwork("Other", "other", f.users.manager);
    const a = (await access.resolveNetworkAccess(f.key, f.users.admin))!;
    const later = new Date(Date.now() + 600_000);
    const token = (n: string, network: string, createdBy: string, more: Record<string, unknown> = {}) =>
      InstallTokenModel.create({
        tokenHash: n.repeat(64),
        node: new mongoose.Types.ObjectId(),
        nodeName: `cn-${n}`,
        role: "cloudnet",
        network,
        createdBy,
        expiresAt: later,
        ...more,
      });
    await token("a", f.id, f.users.manager);
    await token("b", f.id, f.users.admin);
    await token("c", other.id, f.users.manager);
    await token("d", f.id, f.users.manager, { usedAt: new Date() });

    await members.removeNetworkMember(a, f.users.admin, f.users.manager);

    const open = async (n: string) =>
      (await InstallTokenModel.findOne({ tokenHash: n.repeat(64) }).lean())!.expiresAt.getTime() > Date.now();
    expect(await open("a")).toBe(false);
    expect(await open("b")).toBe(true);
    expect(await open("c")).toBe(true);
    // A used one keeps its record as it was.
    expect((await InstallTokenModel.findOne({ tokenHash: "d".repeat(64) }).lean())!.expiresAt).toEqual(later);
  });
});
