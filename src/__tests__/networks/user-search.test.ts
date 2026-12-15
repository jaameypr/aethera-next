import { describe, it, expect, beforeAll } from "vitest";
import { callRoute, makeUser, networkFixture, setUpNetworkDb } from "./fixture";

// The search the member dialog uses is the network's own: who may add
// members finds accounts by part of the name, as text, and nobody else
// finds any. Owner, members and disabled accounts are not offered.

setUpNetworkDb();

let route: typeof import("@/app/api/networks/[key]/user-search/route");
beforeAll(async () => {
  route = await import("@/app/api/networks/[key]/user-search/route");
});

type Found = { _id: string; username: string }[];

async function search(key: string, user: string | null, q?: unknown) {
  const url = `/api/networks/${key}/user-search${q === undefined ? "" : `?q=${encodeURIComponent(String(q))}`}`;
  return callRoute(route.GET, { method: "GET", user, params: { key }, url });
}
const names = (users: Found) => users.map((u) => u.username);

describe("the network's user search", () => {
  it("finds enabled accounts by part of the name, any case, sorted, with a no-store answer", async () => {
    const f = await networkFixture();
    await makeUser("zed");
    await makeUser("Zara");
    const res = await search(f.key, f.users.admin, "Z");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { users } = (await res.json()) as { users: Found };
    expect(names(users)).toEqual([expect.stringMatching(/^zara\d+$/i), expect.stringMatching(/^zed\d+$/)]);
    expect(users[0]).toEqual({ _id: expect.stringMatching(/^[0-9a-f]{24}$/), username: expect.any(String) });
  });

  it("leaves out the owner, the members and the caller, and disabled accounts", async () => {
    const f = await networkFixture();
    const { UserModel } = await import("@/lib/db/models/user");
    const off = await makeUser("offline");
    await UserModel.updateOne({ _id: off }, { enabled: false });
    // Every fixture name holds "e" or "r"; "outsider" is the one that is in no network.
    const { users } = (await (await search(f.key, f.users.admin, "e")).json()) as { users: Found };
    const found = names(users);
    expect(found.some((n) => /^outsider\d+$/.test(n))).toBe(true);
    for (const taken of ["owner", "admin", "manager", "viewer"]) expect(found.some((n) => n.startsWith(taken))).toBe(false);
    expect(found.some((n) => n.startsWith("offline"))).toBe(false);
  });

  it("reads the query as text: a dot is a dot, and a pattern that would throw or match all finds nothing", async () => {
    const f = await networkFixture();
    await makeUser("axb");
    await makeUser("a.b");
    const dot = (await (await search(f.key, f.users.admin, "a.b")).json()) as { users: Found };
    expect(names(dot.users)).toEqual([expect.stringMatching(/^a\.b\d+$/)]);
    for (const q of [".*", "(", "[", "(a+)+$", "\\"]) {
      const res = await search(f.key, f.users.admin, q);
      expect(res.status, q).toBe(200);
      expect(((await res.json()) as { users: Found }).users, q).toEqual([]);
    }
  });

  it("answers nothing for no query, a blank one, and takes at most 64 characters and 10 accounts", async () => {
    const f = await networkFixture();
    for (let i = 0; i < 12; i++) await makeUser("many");
    for (const q of [undefined, "", "   "]) {
      expect(((await (await search(f.key, f.users.admin, q)).json()) as { users: Found }).users).toEqual([]);
    }
    expect(((await (await search(f.key, f.users.admin, "many")).json()) as { users: Found }).users).toHaveLength(10);
    // 5000 characters are cut to 64 before they are looked for: this one then finds the account, not an error.
    await makeUser("a".repeat(64));
    const long = (await (await search(f.key, f.users.admin, "a".repeat(5000))).json()) as { users: Found };
    expect(long.users.length).toBe(1);
  });

  it("is for who may add members: 403 for a manager and a viewer, 404 for who is in no network, a superadmin, and a session that is none", async () => {
    const f = await networkFixture();
    expect((await search(f.key, f.users.manager, "x")).status).toBe(403);
    expect((await search(f.key, f.users.viewer, "x")).status).toBe(403);
    expect((await search(f.key, f.users.outsider, "x")).status).toBe(404);
    expect((await search(f.key, f.users.superadmin, "x")).status).toBe(404);
    expect((await search(f.key, null, "x")).status).toBe(401);
    expect((await search(f.key, f.users.owner, "x")).status).toBe(200);
  });
});
