import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { callRoute, makeUser, networkFixture, setUpNetworkDb } from "./fixture";

// The network routes (#57), with real handlers: a network is seen only by
// its owner and members (404 for anyone else, a superadmin too), and each
// change needs the member's network permission (403 without it).

setUpNetworkDb();

let list: typeof import("@/app/api/networks/route");
let one: typeof import("@/app/api/networks/[key]/route");
let memberList: typeof import("@/app/api/networks/[key]/members/route");
let member: typeof import("@/app/api/networks/[key]/members/[userId]/route");
let access: typeof import("@/lib/networks/network-access");
let maintenance: typeof import("@/lib/services/maintenance");

beforeAll(async () => {
  list = await import("@/app/api/networks/route");
  one = await import("@/app/api/networks/[key]/route");
  memberList = await import("@/app/api/networks/[key]/members/route");
  member = await import("@/app/api/networks/[key]/members/[userId]/route");
  access = await import("@/lib/networks/network-access");
  maintenance = await import("@/lib/services/maintenance");
});

afterEach(() => {
  maintenance.forgetMaintenance();
});

describe("seeing a network (done-when 1)", () => {
  it("is 404 for an outsider and for a superadmin who is no member, and the list leaves it out", async () => {
    const f = await networkFixture();
    for (const user of [f.users.outsider, f.users.superadmin]) {
      const res = await callRoute(one.GET, { method: "GET", user, params: { key: f.key } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Network not found", code: "NETWORK_NOT_FOUND" });
    }
    const res = await callRoute(list.GET, { method: "GET", user: f.users.superadmin });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.networks.map((n: { key: string }) => n.key)).not.toContain(f.key);
    expect(body.canCreate).toBe(true);
  });

  it("is 404 for a key of no network, the same answer as for one the user is not in", async () => {
    const f = await networkFixture();
    const res = await callRoute(one.GET, { method: "GET", user: f.users.owner, params: { key: "nothing-here" } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Network not found", code: "NETWORK_NOT_FOUND" });
  });

  it("shows a viewer the network with only network.view, and never its cluster id", async () => {
    const f = await networkFixture();
    const res = await callRoute(one.GET, { method: "GET", user: f.users.viewer, params: { key: f.key } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ id: f.id, key: f.key, name: "Lobby net", description: "The lobby", role: "viewer" });
    expect(body.permissions).toEqual(["network.view"]);
    expect(body.owner.userId).toBe(f.users.owner);
    expect(typeof body.owner.username).toBe("string");
    expect(typeof body.cloudnetVersion).toBe("string");
    expect(typeof body.createdAt).toBe("string");
    expect("clusterId" in body).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/cluster/i);
  });

  it("lists the networks of a member with the member's role, and says whether the user may create one", async () => {
    const f = await networkFixture();
    const res = await callRoute(list.GET, { method: "GET", user: f.users.viewer });
    const body = await res.json();
    expect(body.networks).toEqual([{ id: f.id, key: f.key, name: "Lobby net", description: "The lobby", role: "viewer" }]);
    expect(body.canCreate).toBe(false);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is 401 without a session, and for a session whose user is gone", async () => {
    const f = await networkFixture();
    expect((await callRoute(one.GET, { method: "GET", user: null, params: { key: f.key } })).status).toBe(401);
    expect((await callRoute(list.GET, { method: "GET", user: null })).status).toBe(401);
    const { UserModel } = await import("@/lib/db/models/user");
    await UserModel.deleteOne({ _id: f.users.viewer });
    expect((await callRoute(one.GET, { method: "GET", user: f.users.viewer, params: { key: f.key } })).status).toBe(401);
    expect((await callRoute(list.GET, { method: "GET", user: f.users.viewer })).status).toBe(401);
  });
});

describe("changing a network", () => {
  it("is 403 for a manager, and done for an admin and the owner", async () => {
    const f = await networkFixture();
    const patch = (user: string, body: unknown) => callRoute(one.PATCH, { method: "PATCH", user, params: { key: f.key }, body });
    expect((await patch(f.users.manager, { name: "Nope" })).status).toBe(403);
    const byAdmin = await patch(f.users.admin, { name: "By admin" });
    expect(byAdmin.status).toBe(200);
    expect(await byAdmin.json()).toMatchObject({ name: "By admin", role: "admin" });
    const byOwner = await patch(f.users.owner, { description: "By owner" });
    expect(byOwner.status).toBe(200);
    const body = await byOwner.json();
    expect(body).toMatchObject({ name: "By admin", description: "By owner", role: "owner" });
    expect("clusterId" in body).toBe(false);
  });

  it("is 404 for a superadmin who is no member, and changes nothing", async () => {
    const f = await networkFixture();
    const res = await callRoute(one.PATCH, { method: "PATCH", user: f.users.superadmin, params: { key: f.key }, body: { name: "X" } });
    expect(res.status).toBe(404);
    expect((await access.resolveNetworkAccess(f.key, f.users.owner))?.name).toBe("Lobby net");
  });

  it("refuses a bad name, a bad description, nothing to change and a body that is no JSON with 400", async () => {
    const f = await networkFixture();
    const patch = (body: unknown) => callRoute(one.PATCH, { method: "PATCH", user: f.users.admin, params: { key: f.key }, body });
    expect(await (await patch({ name: "" })).json()).toMatchObject({ code: "BAD_NAME" });
    expect(await (await patch({ description: "x".repeat(501) })).json()).toMatchObject({ code: "BAD_DESCRIPTION" });
    expect(await (await patch({})).json()).toMatchObject({ code: "NOTHING_TO_CHANGE" });
    expect((await patch("{nope")).status).toBe(400);
    expect((await patch([1])).status).toBe(400);
  });

  it("is 503 during maintenance for an admin, but 404 for an outsider: who may not is told first", async () => {
    const f = await networkFixture();
    await maintenance.setMaintenance({ reason: "move", by: null });
    const asAdmin = await callRoute(one.PATCH, { method: "PATCH", user: f.users.admin, params: { key: f.key }, body: { name: "X" } });
    expect(asAdmin.status).toBe(503);
    expect(await asAdmin.json()).toMatchObject({ code: "MAINTENANCE" });
    const asOutsider = await callRoute(one.PATCH, { method: "PATCH", user: f.users.outsider, params: { key: f.key }, body: { name: "X" } });
    expect(asOutsider.status).toBe(404);
    const asManager = await callRoute(one.PATCH, { method: "PATCH", user: f.users.manager, params: { key: f.key }, body: { name: "X" } });
    expect(asManager.status).toBe(403);
    // Reading goes on.
    expect((await callRoute(one.GET, { method: "GET", user: f.users.admin, params: { key: f.key } })).status).toBe(200);
  });
});

describe("creating a network", () => {
  it("is 403 without networks.create, also for an admin of another network", async () => {
    const f = await networkFixture();
    const res = await callRoute(list.POST, { method: "POST", user: f.users.admin, body: { name: "New", key: "new-net" } });
    expect(res.status).toBe(403);
    expect(await access.resolveNetworkAccess("new-net", f.users.admin)).toBeNull();
  });

  it("makes the creator its owner", async () => {
    const creator = await makeUser("creator", [{ name: "networks.create", allow: true }]);
    const res = await callRoute(list.POST, {
      method: "POST",
      user: creator,
      body: { name: "New", key: "new-net", description: "Mine" },
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ key: "new-net" });
    const made = await access.resolveNetworkAccess("new-net", creator);
    expect(made?.role).toBe("owner");
  });

  it("refuses a bad name, key or description with 400, and a key that is taken with 409", async () => {
    const creator = await makeUser("creator", [{ name: "networks.create", allow: true }]);
    const post = (body: unknown) => callRoute(list.POST, { method: "POST", user: creator, body });
    expect((await post({ name: "", key: "a1" })).status).toBe(400);
    expect((await post({ name: "A", key: "A B" })).status).toBe(400);
    expect((await post({ name: "A", key: "a1", description: "x".repeat(501) })).status).toBe(400);
    expect((await post({ name: "A", key: "a1", description: 5 })).status).toBe(400);
    const withNull = await post({ name: "A", key: "a1", description: null });
    expect(withNull.status).toBe(400);
    expect(await withNull.json()).toMatchObject({ code: "BAD_DESCRIPTION" });
    expect((await post(null)).status).toBe(400);
    expect((await post({ name: "A", key: "a1" })).status).toBe(201);
    const again = await post({ name: "B", key: "a1" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "NETWORK_KEY_TAKEN" });
  });
});

describe("the members routes", () => {
  it("lists the members to a viewer, and says the viewer cannot manage them", async () => {
    const f = await networkFixture();
    const res = await callRoute(memberList.GET, { method: "GET", user: f.users.viewer, params: { key: f.key } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.owner.userId).toBe(f.users.owner);
    expect(body.members).toHaveLength(3);
    expect(body.canManage).toBe(false);
    const asAdmin = await (await callRoute(memberList.GET, { method: "GET", user: f.users.admin, params: { key: f.key } })).json();
    expect(asAdmin.canManage).toBe(true);
  });

  it("lets an admin add a member, who then sees the network; a manager may not", async () => {
    const f = await networkFixture();
    const add = (user: string) =>
      callRoute(memberList.POST, { method: "POST", user, params: { key: f.key }, body: { userId: f.users.outsider, role: "viewer" } });
    expect((await add(f.users.manager)).status).toBe(403);
    const res = await add(f.users.admin);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ userId: f.users.outsider, role: "viewer" });
    expect((await callRoute(one.GET, { method: "GET", user: f.users.outsider, params: { key: f.key } })).status).toBe(200);
  });

  it("is 404 for a superadmin who is no member, and adds nobody", async () => {
    const f = await networkFixture();
    const res = await callRoute(memberList.POST, {
      method: "POST",
      user: f.users.superadmin,
      params: { key: f.key },
      body: { userId: f.users.superadmin, role: "admin" },
    });
    expect(res.status).toBe(404);
    expect(await access.resolveNetworkAccess(f.key, f.users.superadmin)).toBeNull();
  });

  it("changes a member's role", async () => {
    const f = await networkFixture();
    const res = await callRoute(member.PATCH, {
      method: "PATCH",
      user: f.users.admin,
      params: { key: f.key, userId: f.users.viewer },
      body: { role: "manager" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ userId: f.users.viewer, role: "manager" });
    const asManager = await callRoute(member.PATCH, {
      method: "PATCH",
      user: f.users.manager,
      params: { key: f.key, userId: f.users.viewer },
      body: { role: "admin" },
    });
    expect(asManager.status).toBe(403);
  });

  it("removes a member, who then gets 404", async () => {
    const f = await networkFixture();
    const res = await callRoute(member.DELETE, {
      method: "DELETE",
      user: f.users.admin,
      params: { key: f.key, userId: f.users.viewer },
    });
    expect(res.status).toBe(204);
    expect((await callRoute(one.GET, { method: "GET", user: f.users.viewer, params: { key: f.key } })).status).toBe(404);
  });

  it("refuses a member's removal to a manager and a viewer", async () => {
    const f = await networkFixture();
    for (const user of [f.users.manager, f.users.viewer]) {
      const res = await callRoute(member.DELETE, { method: "DELETE", user, params: { key: f.key, userId: f.users.admin } });
      expect(res.status).toBe(403);
    }
    expect((await access.resolveNetworkAccess(f.key, f.users.admin))?.role).toBe("admin");
  });

  it("takes a member's id in upper-case hex as the same member, each change with its entry", async () => {
    const f = await networkFixture();
    const { ProjectLogModel } = await import("@/lib/db/models/project-log");
    const added = await callRoute(memberList.POST, {
      method: "POST",
      user: f.users.admin,
      params: { key: f.key },
      body: { userId: f.users.outsider.toUpperCase(), role: "viewer" },
    });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({ userId: f.users.outsider, role: "viewer" });
    const changed = await callRoute(member.PATCH, {
      method: "PATCH",
      user: f.users.admin,
      params: { key: f.key, userId: f.users.outsider.toUpperCase() },
      body: { role: "manager" },
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ userId: f.users.outsider, role: "manager" });
    const removed = await callRoute(member.DELETE, {
      method: "DELETE",
      user: f.users.admin,
      params: { key: f.key, userId: f.users.outsider.toUpperCase() },
    });
    expect(removed.status).toBe(204);
    expect(await access.resolveNetworkAccess(f.key, f.users.outsider)).toBeNull();
    const logged = await ProjectLogModel.find({ projectKey: `_network:${f.id}`, action: /^NETWORK_MEMBER_/ })
      .sort({ _id: 1 })
      .lean();
    expect(logged.map((e) => [e.action, (e.details as { memberId?: string }).memberId])).toEqual([
      ["NETWORK_MEMBER_ADDED", f.users.outsider],
      ["NETWORK_MEMBER_ROLE_CHANGED", f.users.outsider],
      ["NETWORK_MEMBER_REMOVED", f.users.outsider],
    ]);
  });

  it("does not let an upper-case id of the owner past the owner's place", async () => {
    const f = await networkFixture();
    const owner = f.users.owner.toUpperCase();
    const add = await callRoute(memberList.POST, {
      method: "POST",
      user: f.users.admin,
      params: { key: f.key },
      body: { userId: owner, role: "viewer" },
    });
    expect(add.status).toBe(409);
    for (const res of [
      await callRoute(member.PATCH, { method: "PATCH", user: f.users.admin, params: { key: f.key, userId: owner }, body: { role: "viewer" } }),
      await callRoute(member.DELETE, { method: "DELETE", user: f.users.admin, params: { key: f.key, userId: owner } }),
    ]) {
      expect(res.status).toBe(404);
    }
    expect((await access.resolveNetworkAccess(f.key, f.users.owner))?.role).toBe("owner");
  });
});
