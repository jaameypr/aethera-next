// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

// The sidebar's "Networks" link, through the real (app)/layout.tsx: shown to
// who may create a network and to who owns or belongs to one, after Projects.

const { user, hasAnyNetwork } = vi.hoisted(() => ({
  user: { permissions: [] as { name: string; allow: boolean }[] },
  hasAnyNetwork: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("@/lib/auth/guards", () => ({ requireSession: vi.fn(async () => ({ userId: "u1", roles: [] })) }));
vi.mock("@/lib/services/user.service", () => ({
  getUserById: vi.fn(async () => ({
    _id: { toString: () => "u1" },
    username: "ada",
    email: "ada@test.com",
    enabled: true,
    roles: [],
    permissions: user.permissions,
    createdAt: new Date(),
    updatedAt: new Date(),
  })),
}));
vi.mock("@/lib/services/role.service", () => ({ listAllRoles: vi.fn(async () => []) }));
vi.mock("@/lib/services/project.service", () => ({ listProjects: vi.fn(async () => []) }));
vi.mock("@/lib/services/module-manager.service", () => ({ getModuleSidebarItems: vi.fn(async () => []) }));
vi.mock("@/lib/services/maintenance", () => ({ getMaintenanceNotice: () => null }));
vi.mock("@/lib/networks/network-access", () => ({ hasAnyNetwork }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("@/components/auth/token-refresher", () => ({ TokenRefresher: () => null }));
vi.mock("@/components/layout/maintenance-banner", () => ({ MaintenanceBanner: () => null }));
vi.mock("@/components/layout/user-profile-button", () => ({ UserProfileButton: () => null }));
vi.mock("@/components/layout/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/layout/command-palette", () => ({ CommandPalette: () => null }));
vi.mock("@/components/ui/language-switcher", () => ({ LanguageSwitcher: () => null }));
vi.mock("@/components/ui/theme-switcher", () => ({ ThemeSwitcher: () => null }));

import AppLayout from "@/app/(app)/layout";

beforeEach(() => {
  // jsdom has no scrollTo, matchMedia or localStorage guarantees: the shell asks for them.
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  user.permissions = [];
  hasAnyNetwork.mockResolvedValue(false);
});
afterEach(() => cleanup());

async function shell() {
  render(await AppLayout({ children: <p>page</p> }));
}

describe("the Networks link in the sidebar", () => {
  it("is not shown to who may not create a network and is in none", async () => {
    await shell();
    expect(screen.queryByRole("link", { name: "Networks" })).toBeNull();
  });

  it("is shown to a member of a network, after Projects", async () => {
    hasAnyNetwork.mockResolvedValue(true);
    await shell();
    const link = screen.getByRole("link", { name: "Networks" });
    expect(link.getAttribute("href")).toBe("/networks");
    const projects = screen.getByRole("link", { name: "Projects" });
    expect(projects.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is shown to who holds networks.create only", async () => {
    user.permissions = [{ name: "networks.create", allow: true }];
    await shell();
    expect(screen.getByRole("link", { name: "Networks" }).getAttribute("href")).toBe("/networks");
  });
});
