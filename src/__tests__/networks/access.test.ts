import { describe, it, expect, beforeAll } from "vitest";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { networkFixture, setUpNetworkDb } from "./fixture";

// Who may see a network, and what they may do in it, comes from the
// network's owner and members only. A global permission, even `*`, gives
// nothing here: a superadmin who is not a member does not see the network.

setUpNetworkDb();

let access: typeof import("@/lib/networks/network-access");
beforeAll(async () => {
  access = await import("@/lib/networks/network-access");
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

describe("a user's access to a network", () => {
  it("is the owner's, with every network permission", async () => {
    const f = await networkFixture();
    const a = await access.resolveNetworkAccess(f.key, f.users.owner);
    expect(a).toMatchObject({ id: f.id, key: f.key, name: "Lobby net", role: "owner" });
    expect(a!.permissions.size).toBe(10);
  });

  it("is each member's, by role", async () => {
    const f = await networkFixture();
    expect((await access.resolveNetworkAccess(f.key, f.users.admin))?.role).toBe("admin");
    expect((await access.resolveNetworkAccess(f.key, f.users.admin))?.permissions.size).toBe(10);
    expect((await access.resolveNetworkAccess(f.key, f.users.manager))?.role).toBe("manager");
    expect((await access.resolveNetworkAccess(f.key, f.users.manager))?.permissions.size).toBe(7);
    expect((await access.resolveNetworkAccess(f.key, f.users.viewer))?.role).toBe("viewer");
    expect([...(await access.resolveNetworkAccess(f.key, f.users.viewer))!.permissions]).toEqual(["network.view"]);
  });

  it("is nobody else's: not an outsider's, and not a superadmin's (permission *)", async () => {
    const f = await networkFixture();
    expect(await access.resolveNetworkAccess(f.key, f.users.outsider)).toBeNull();
    expect(await access.resolveNetworkAccess(f.key, f.users.superadmin)).toBeNull();
  });

  it("is null for a key that is not one, a key of no network, and an id that is not a user's", async () => {
    const f = await networkFixture();
    expect(await access.resolveNetworkAccess("LOBBY", f.users.owner)).toBeNull();
    expect(await access.resolveNetworkAccess("../x", f.users.owner)).toBeNull();
    expect(await access.resolveNetworkAccess("other", f.users.owner)).toBeNull();
    expect(await access.resolveNetworkAccess(f.key, "nope")).toBeNull();
    expect(await access.resolveNetworkAccess({ $ne: "x" } as unknown as string, f.users.owner)).toBeNull();
    expect(await access.resolveNetworkAccess(f.key, new mongoose.Types.ObjectId().toString())).toBeNull();
  });

  it("refuses a manager the node console with 403, and a superadmin with 404", async () => {
    const f = await networkFixture();
    expect(await refusal(access.assertNetworkPermission(f.key, f.users.manager, "network.node-console"))).toEqual({
      status: 403,
      code: "NETWORK_FORBIDDEN",
    });
    expect(await refusal(access.assertNetworkPermission(f.key, f.users.superadmin, "network.view"))).toEqual({
      status: 404,
      code: "NETWORK_NOT_FOUND",
    });
    expect(await refusal(access.assertNetworkPermission(f.key, f.users.outsider, "network.view"))).toEqual({
      status: 404,
      code: "NETWORK_NOT_FOUND",
    });
    await expect(access.assertNetworkPermission(f.key, f.users.admin, "network.node-console")).resolves.toMatchObject({
      role: "admin",
    });
  });
});

describe("the networks open to a user", () => {
  it("are none for an outsider and none for a superadmin", async () => {
    const f = await networkFixture();
    expect(await access.networksOpenTo(f.users.outsider)).toEqual([]);
    expect(await access.networksOpenTo(f.users.superadmin)).toEqual([]);
    expect(await access.hasAnyNetwork(f.users.outsider)).toBe(false);
    expect(await access.hasAnyNetwork(f.users.superadmin)).toBe(false);
  });

  it("are those the user owns or is in, with the user's role, by name", async () => {
    const f = await networkFixture();
    const viewer = await access.networksOpenTo(f.users.viewer);
    expect(viewer).toEqual([{ id: f.id, key: f.key, name: "Lobby net", description: "The lobby", role: "viewer" }]);
    expect((await access.networksOpenTo(f.users.owner))[0].role).toBe("owner");
    expect(await access.hasAnyNetwork(f.users.viewer)).toBe(true);
    expect(await access.hasAnyNetwork(f.users.owner)).toBe(true);

    const { createNetwork } = await import("@/lib/networks/network.service");
    await createNetwork("Alpha", "alpha", f.users.viewer);
    expect((await access.networksOpenTo(f.users.viewer)).map((n) => [n.name, n.role])).toEqual([
      ["Alpha", "owner"],
      ["Lobby net", "viewer"],
    ]);
  });

  it("are sorted by name whatever its case", async () => {
    const { createNetwork } = await import("@/lib/networks/network.service");
    const f = await networkFixture();
    for (const [name, key] of [["Zeta", "zeta"], ["alpha", "alpha"], ["Beta", "beta"]]) {
      await createNetwork(name, key, f.users.outsider);
    }
    expect((await access.networksOpenTo(f.users.outsider)).map((n) => n.name)).toEqual(["alpha", "Beta", "Zeta"]);
  });

  it("are none for an id that is not a user's", async () => {
    await networkFixture();
    expect(await access.networksOpenTo("nope")).toEqual([]);
    expect(await access.hasAnyNetwork("nope")).toBe(false);
  });
});
