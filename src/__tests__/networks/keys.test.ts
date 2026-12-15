import { describe, it, expect, beforeAll } from "vitest";
import { callRoute, makeUser, networkFixture, setUpNetworkDb } from "./fixture";

// A key that is a fixed page of /networks cannot name a network: `new` would
// be the wizard, not the network. One rule decides, for the service, the
// record and the browser.

setUpNetworkDb();

let names: typeof import("@/lib/networks/names");
let keys: typeof import("@/lib/networks/keys");
let service: typeof import("@/lib/networks/network.service");
let list: typeof import("@/app/api/networks/route");
beforeAll(async () => {
  names = await import("@/lib/networks/names");
  keys = await import("@/lib/networks/keys");
  service = await import("@/lib/networks/network.service");
  list = await import("@/app/api/networks/route");
});

describe("network keys", () => {
  it("refuse `new`, and take what only starts or holds it", () => {
    expect(names.isNetworkKey("new")).toBe(false);
    for (const key of ["new-york", "newer", "a-new", "new1", "lobby"]) expect(names.isNetworkKey(key), key).toBe(true);
    expect(keys.RESERVED_NETWORK_KEYS).toContain("new");
    expect(keys.networkKeyProblem("new")).toBe("reserved");
    expect(keys.networkKeyProblem("a")).toBe("short");
    expect(keys.networkKeyProblem("Lobby")).toBe("format");
    expect(keys.networkKeyProblem("x".repeat(33))).toBe("long");
    expect(keys.networkKeyProblem("lobby")).toBeNull();
  });

  it("are refused by the service with BAD_KEY, and no network is made", async () => {
    const owner = await makeUser("owner");
    await expect(service.createNetwork("New", "new", owner)).rejects.toMatchObject({ statusCode: 400, code: "BAD_KEY" });
    const { NetworkModel } = await import("@/lib/db/models/network");
    expect(await NetworkModel.countDocuments({ key: "new" })).toBe(0);
  });

  it("are refused by the record itself", async () => {
    const owner = await makeUser("owner");
    const { NetworkModel } = await import("@/lib/db/models/network");
    await expect(NetworkModel.create({ name: "New", key: "new", owner })).rejects.toMatchObject({ name: "ValidationError" });
  });

  it("are refused by the route with 400", async () => {
    const f = await networkFixture();
    const { UserModel } = await import("@/lib/db/models/user");
    await UserModel.updateOne({ _id: f.users.outsider }, { $set: { permissions: [{ name: "networks.create", allow: true }] } });
    const res = await callRoute(list.POST, { method: "POST", user: f.users.outsider, body: { name: "New", key: "new" } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("BAD_KEY");
  });
});
