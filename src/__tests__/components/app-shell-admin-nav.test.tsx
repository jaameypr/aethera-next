// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, cleanup } from "@testing-library/react";

// The sidebar, the jump-to palette and the breadcrumb offer a user only the
// admin pages they may open. A link that ends on /unauthorized is a bug.
// The page's own layout builds the shell here, so the test sees what the user
// sees, whatever the shell's props are called.

const user = vi.hoisted(() => ({ permissions: [] as { name: string; allow: boolean }[] }));
const nav = vi.hoisted(() => ({ pathname: "/dashboard" }));
const getModuleSidebarItems = vi.hoisted(() =>
  vi.fn(async () => [{ moduleId: "wiki", label: "Wiki", type: "docker" as const }]),
);

vi.mock("@/lib/auth/guards", () => ({ requireSession: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/services/user.service", () => ({
  getUserById: async () => ({
    _id: "u1",
    username: "ada",
    email: "ada@example.com",
    enabled: true,
    roles: [],
    permissions: user.permissions,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }),
}));
vi.mock("@/lib/services/role.service", () => ({ listAllRoles: async () => [] }));
vi.mock("@/lib/services/project.service", () => ({ listProjects: async () => [] }));
vi.mock("@/lib/services/module-manager.service", () => ({ getModuleSidebarItems }));
vi.mock("@/lib/services/maintenance", () => ({ getMaintenanceNotice: () => null }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  usePathname: () => nav.pathname,
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
vi.mock("@/components/layout/user-profile-button", () => ({ UserProfileButton: () => null }));
vi.mock("@/components/layout/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/layout/logo", () => ({ Logo: () => null }));
vi.mock("@/components/ui/language-switcher", () => ({ LanguageSwitcher: () => null }));
vi.mock("@/components/ui/theme-switcher", () => ({ ThemeSwitcher: () => null }));
vi.mock("@/components/auth/token-refresher", () => ({ TokenRefresher: () => null }));
vi.mock("@/components/layout/maintenance-banner", () => ({ MaintenanceBanner: () => null }));
vi.mock("@/components/layout/command-palette", () => ({
  CommandPalette: ({ items }: { items: { id: string; href: string }[] }) => (
    <ul data-testid="palette">
      {items.map((item) => (
        <li key={item.id}>{item.href}</li>
      ))}
    </ul>
  ),
}));

import AppLayout from "@/app/(app)/layout";

const allow = (...names: string[]) => names.map((name) => ({ name, allow: true }));

const ADMIN_PAGES = ["/admin", "/admin/users", "/admin/roles", "/admin/modules", "/admin/nodes", "/admin/audit-log"];

async function shell(...names: string[]) {
  user.permissions = allow(...names);
  render(await AppLayout({ children: null }));
}

/** The admin pages the sidebar links to. */
function sidebarAdminLinks(): string[] {
  const aside = document.querySelector("aside")!;
  return [...aside.querySelectorAll("a")]
    .map((a) => a.getAttribute("href")!)
    .filter((href) => ADMIN_PAGES.includes(href));
}
function paletteAdminLinks(): string[] {
  return [...screen.getByTestId("palette").querySelectorAll("li")]
    .map((li) => li.textContent!)
    .filter((href) => ADMIN_PAGES.includes(href));
}

beforeAll(() => {
  // jsdom has no scrolling; the shell scrolls its main column to the top on each page.
  Element.prototype.scrollTo = () => {};
});
beforeEach(() => {
  nav.pathname = "/dashboard";
  vi.clearAllMocks();
});
afterEach(cleanup);

describe("the admin links", () => {
  it("offer nodes.manage alone Admin → System and the nodes, and nothing else", async () => {
    await shell("nodes.manage");
    expect(sidebarAdminLinks()).toEqual(["/admin", "/admin/nodes"]);
    expect(paletteAdminLinks()).toEqual(["/admin", "/admin/nodes"]);
  });

  it.each([
    [["admin.roles"], ["/admin/roles"]],
    [["admin.users"], ["/admin", "/admin/users"]],
    [["admin.system"], ["/admin", "/admin/audit-log"]],
    [["admin.mail"], []],
    [["admin.mail", "module.access"], ["/admin/modules"]],
    [["module.access"], []],
  ])("offer %j only %j", async (names, links) => {
    await shell(...names);
    expect(sidebarAdminLinks()).toEqual(links);
    expect(paletteAdminLinks()).toEqual(links);
  });

  it("offer a full admin every admin page", async () => {
    await shell("*");
    expect(sidebarAdminLinks()).toEqual(ADMIN_PAGES);
  });

  it("show no admin heading when no admin page is left", async () => {
    await shell("admin.mail");
    expect(screen.queryByText("Admin")).toBeNull();
  });

  it("do not link the breadcrumb's Admin for someone who may not open Admin → System", async () => {
    nav.pathname = "/admin/roles";
    await shell("admin.roles");
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(crumbs.querySelector('a[href="/admin"]')).toBeNull();
    expect(crumbs.textContent).toContain("Admin");
  });

  it("link the breadcrumb's Admin for someone who may open it", async () => {
    nav.pathname = "/admin/nodes";
    await shell("nodes.manage");
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(crumbs.querySelector('a[href="/admin"]')).not.toBeNull();
  });
});

describe("the module links", () => {
  // They open /api/modules/<id>/launch, which needs module.access.
  it("are offered to module.access", async () => {
    await shell("module.access");
    expect(document.querySelector('a[href="/api/modules/wiki/launch"]')).not.toBeNull();
  });

  it.each([["admin.mail"], ["admin.system"], ["nodes.manage"]])("are not offered to %s alone", async (permission) => {
    await shell(permission);
    expect(getModuleSidebarItems).not.toHaveBeenCalled();
    expect(document.querySelector('a[href="/api/modules/wiki/launch"]')).toBeNull();
  });
});
