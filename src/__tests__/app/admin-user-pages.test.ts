import { describe, it, expect, vi, beforeEach } from "vitest";

// Admin → Users and Admin → Roles. The admin area lets in any of admin.users,
// admin.roles, admin.system and nodes.manage; each of these pages lists what
// only its own permission may see, as its API does.

const granted = vi.hoisted(() => ({ names: new Set<string>() }));
const asked = vi.hoisted(() => [] as string[]);
const listAllUsers = vi.hoisted(() => vi.fn(async () => []));
const listAllRoles = vi.hoisted(() => vi.fn(async () => []));
const importTotals = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock("@/lib/auth/guards", () => ({
  requirePermission: async (name: string) => {
    asked.push(name);
    if (!granted.names.has(name)) throw new Error("redirect /unauthorized");
    return { userId: "u1" };
  },
}));
vi.mock("@/lib/services/user.service", () => ({ listAllUsers }));
vi.mock("@/lib/services/role.service", () => ({ listAllRoles }));
// The users page also shows what each user imported, and whether the viewer may change the limit.
vi.mock("@/lib/services/backup-imports.service", () => ({ getImportLimit: async () => 0, importTotals }));
vi.mock("@/lib/db/connection", () => ({ connectDB: async () => undefined }));
vi.mock("@/lib/db/models/user", () => ({
  UserModel: { findById: () => ({ select: () => ({ lean: async () => null }) }) },
}));
vi.mock("@/lib/db/models/role", () => ({ RoleModel: { find: () => ({ lean: async () => [] }) } }));
// What the panels offer is grant-limits' to work out (see admin-grant-limits.test).
vi.mock("@/lib/services/grant-limits", () => ({
  adminOffer: async () => ({ selfId: "u1", users: [], givableRoles: [], roles: [] }),
}));
vi.mock("@/components/admin/users-panel", () => ({ AdminUsersPanel: () => null }));
vi.mock("@/components/admin/roles-panel", () => ({ AdminRolesPanel: () => null }));

import AdminUsersPage from "@/app/(app)/admin/users/page";
import AdminRolesPage from "@/app/(app)/admin/roles/page";

beforeEach(() => {
  granted.names.clear();
  asked.length = 0;
  vi.clearAllMocks();
});

describe("Admin → Users", () => {
  it.each([["admin.roles"], ["admin.mail"], ["admin.system"], ["nodes.manage"]])(
    "lists no user for %s alone",
    async (permission) => {
      granted.names.add(permission);
      await expect(AdminUsersPage()).rejects.toThrow("redirect /unauthorized");
      expect(asked).toEqual(["admin.users"]);
      expect(listAllUsers).not.toHaveBeenCalled();
      expect(importTotals).not.toHaveBeenCalled();
    },
  );

  it("lists the users for admin.users", async () => {
    granted.names.add("admin.users");
    await AdminUsersPage();
    expect(listAllUsers).toHaveBeenCalledTimes(1);
    expect(importTotals).toHaveBeenCalledTimes(1);
  });
});

describe("Admin → Roles", () => {
  it.each([["admin.users"], ["admin.mail"], ["admin.system"], ["nodes.manage"]])("lists no role for %s alone", async (permission) => {
    granted.names.add(permission);
    await expect(AdminRolesPage()).rejects.toThrow("redirect /unauthorized");
    expect(asked).toEqual(["admin.roles"]);
    expect(listAllRoles).not.toHaveBeenCalled();
  });

  it("lists the roles for admin.roles", async () => {
    granted.names.add("admin.roles");
    await AdminRolesPage();
    expect(listAllRoles).toHaveBeenCalledTimes(1);
  });
});
