import { describe, it, expect, vi, beforeEach } from "vitest";

// The import limit is a setting of the panel's: only who may change those
// (admin.system) sets it. The users' page, with each user's import total and
// their mail addresses, is for who manages users (admin.users), and hands no
// password hash to the browser.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const SESSION = { userId: "65f000000000000000000001", roles: [] };
const guards = vi.hoisted(() => ({
  granted: new Set<string>(),
  requirePermission: vi.fn(),
  requireSession: vi.fn(),
}));
vi.mock("@/lib/auth/guards", () => ({
  requireSession: guards.requireSession,
  requirePermission: guards.requirePermission,
}));

const service = vi.hoisted(() => ({
  setImportLimit: vi.fn(async (bytes: number) => bytes),
  getImportLimit: vi.fn(async () => 1000),
  importTotals: vi.fn(async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, { stored: 10, inProgress: 2 }])),
  ),
}));
vi.mock("@/lib/services/backup-imports.service", () => service);

const users = vi.hoisted(() => ({
  listAllUsers: vi.fn(async () => [
    { _id: "65f0000000000000000000a1", username: "alice", email: "a@x", enabled: true, roles: ["admin"], permissions: [] },
  ]),
}));
vi.mock("@/lib/services/user.service", () => users);
vi.mock("@/lib/services/role.service", () => ({ listAllRoles: vi.fn(async () => []) }));
vi.mock("@/lib/db/connection", () => ({ connectDB: vi.fn(async () => {}) }));
vi.mock("@/lib/db/models/user", () => ({
  UserModel: {
    findById: () => ({
      select: () => ({ lean: async () => ({ roles: [], permissions: [...guards.granted].map((name) => ({ name, allow: true })) }) }),
    }),
  },
}));
vi.mock("@/lib/db/models/role", () => ({ RoleModel: { find: () => ({ lean: async () => [] }) } }));
// What the panel offers is grant-limits' to work out (see admin-grant-limits.test).
vi.mock("@/lib/services/grant-limits", () => ({
  adminOffer: async () => ({ selfId: SESSION.userId, users: [], givableRoles: [], roles: [] }),
}));
vi.mock("@/components/admin/users-panel", () => ({ AdminUsersPanel: () => null }));

beforeEach(() => {
  guards.granted = new Set();
  guards.requirePermission.mockImplementation(async (name: string) => {
    if (!guards.granted.has(name)) throw new Error(`NEXT_REDIRECT /unauthorized (${name})`);
    return SESSION;
  });
  service.setImportLimit.mockClear();
  globalThis.aetheraMaintenance = { loaded: true, value: null };
});

describe("setting the import limit", () => {
  it("needs admin.system: who only manages users may not", async () => {
    const { setImportLimitAction } = await import("@/app/(app)/actions/admin");
    guards.granted = new Set(["admin.users"]);

    await expect(setImportLimitAction(5)).rejects.toThrow(/unauthorized/);
    expect(service.setImportLimit).not.toHaveBeenCalled();

    guards.granted = new Set(["admin.system"]);
    expect(await setImportLimitAction(5)).toBe(5);
    expect(service.setImportLimit).toHaveBeenCalledWith(5);
  });
});

describe("the users' page", () => {
  it("needs admin.users", async () => {
    const { default: AdminUsersPage } = await import("@/app/(app)/admin/users/page");
    guards.granted = new Set(["admin.mail"]);

    await expect(AdminUsersPage()).rejects.toThrow(/unauthorized \(admin\.users\)/);
  });

  it("hands each user's import total and the limit to the panel; the field to change it only with admin.system", async () => {
    const { default: AdminUsersPage } = await import("@/app/(app)/admin/users/page");
    guards.granted = new Set(["admin.users"]);

    const page = (await AdminUsersPage()) as { props: { imports: unknown; initialUsers: unknown[] } };

    expect(page.props.imports).toEqual({
      limit: 1000,
      canEditLimit: false,
      totals: { "65f0000000000000000000a1": { stored: 10, inProgress: 2 } },
    });

    guards.granted = new Set(["admin.users", "admin.system"]);
    const again = (await AdminUsersPage()) as { props: { imports: { canEditLimit: boolean } } };
    expect(again.props.imports.canEditLimit).toBe(true);
  });
});
