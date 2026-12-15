import { describe, it, expect } from "vitest";
import {
  NETWORK_PERMISSIONS,
  NETWORK_ROLES,
  ROLE_NETWORK_PERMISSIONS,
  isNetworkMemberRole,
  isNetworkPermission,
  networkPermissionsOf,
} from "@/lib/networks/permissions";
import { PERMISSION_DEFINITIONS, PERMISSION_QUICK_PRESETS } from "@/lib/permission-presets";

// A network permission comes from the user's role in that network only
// (owner, or a member's role). It is never a global permission, so no
// wildcard and no global role can grant one.

const sorted = (s: ReadonlySet<string>) => [...s].sort();

describe("the network roles", () => {
  it("gives an admin and the owner every network permission", () => {
    expect(sorted(networkPermissionsOf("admin"))).toEqual([...NETWORK_PERMISSIONS].sort());
    expect(sorted(networkPermissionsOf("owner"))).toEqual([...NETWORK_PERMISSIONS].sort());
    expect(NETWORK_PERMISSIONS).toHaveLength(10);
  });

  it("gives a manager all but the node console, members and settings", () => {
    expect(sorted(networkPermissionsOf("manager"))).toEqual([
      "network.backups", "network.console", "network.files", "network.players",
      "network.services", "network.templates", "network.view",
    ]);
  });

  it("gives a viewer only network.view", () => {
    expect(sorted(networkPermissionsOf("viewer"))).toEqual(["network.view"]);
  });

  it("knows no wildcard and no other role", () => {
    for (const v of ["network.*", "*", "Network.view"]) expect(isNetworkPermission(v)).toBe(false);
    for (const v of ["owner", "Admin", "", null]) expect(isNetworkMemberRole(v)).toBe(false);
  });

  it("knows the three member roles and the ten permissions", () => {
    expect(NETWORK_ROLES).toEqual(["admin", "manager", "viewer"]);
    for (const r of NETWORK_ROLES) expect(isNetworkMemberRole(r)).toBe(true);
    for (const p of NETWORK_PERMISSIONS) expect(isNetworkPermission(p)).toBe(true);
    expect(Object.keys(ROLE_NETWORK_PERMISSIONS).sort()).toEqual(["admin", "manager", "viewer"]);
  });

  it("hands out sets that cannot be changed", () => {
    const viewer = networkPermissionsOf("viewer") as Set<string>;
    expect(Object.isFrozen(viewer)).toBe(true);
    expect(() => viewer.add("network.node-console")).toThrow();
    expect(networkPermissionsOf("viewer").has("network.node-console" as never)).toBe(false);
  });

  it("adds networks.create as a global permission, in the admin preset, and no network.* to the global list", () => {
    expect(PERMISSION_DEFINITIONS.find((d) => d.name === "networks.create")?.category).toBe("Networks");
    expect(PERMISSION_DEFINITIONS.some((d) => d.name.startsWith("network."))).toBe(false);
    const admin = PERMISSION_QUICK_PRESETS.find((p) => p.name === "admin")!;
    expect(admin.permissions).toContainEqual({ name: "networks.create", allow: true });
  });
});
