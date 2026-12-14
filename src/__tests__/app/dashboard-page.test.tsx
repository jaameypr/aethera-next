import { describe, it, expect, vi, beforeEach } from "vitest";
import { isValidElement, type ReactNode } from "react";

// The dashboard's update banner is for admin.system: the version status it
// reads (/api/admin/version-status) answers no one else, so for anyone else it
// would only ask and show nothing. admin.mail alone is not among them either.

const user = vi.hoisted(() => ({ permissions: [] as { name: string; allow: boolean }[] }));

vi.mock("@/lib/auth/guards", () => ({ requireSession: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/i18n/server", () => ({ getServerT: async () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/services/user.service", () => ({
  getUserById: async () => ({ username: "ada", roles: [], permissions: user.permissions }),
}));
vi.mock("@/lib/services/project.service", () => ({ listProjects: async () => [] }));
vi.mock("@/lib/services/server.service", () => ({ listServers: async () => [] }));
vi.mock("@/lib/services/role.service", () => ({ listAllRoles: async () => [] }));
vi.mock("@/lib/services/permission-check", () => ({ checkPermission: async () => false }));
vi.mock("@/components/projects/project-card", () => ({ ProjectCard: () => null }));
vi.mock("@/components/projects/create-project-dialog", () => ({ CreateProjectDialog: () => null }));
vi.mock("@/components/ui/animated-counter", () => ({ AnimatedCounter: () => null }));
vi.mock("@/components/ui/empty-state", () => ({ EmptyState: () => null }));
vi.mock("@/components/layout/page-header", () => ({ PageHeader: () => null }));
vi.mock("@/components/admin/version-available-alert", () => ({ VersionAvailableAlert: () => null }));

import DashboardPage from "@/app/(app)/dashboard/page";
import { VersionAvailableAlert } from "@/components/admin/version-available-alert";

/** Whether the page's tree holds the update banner. */
function hasBanner(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(hasBanner);
  if (!isValidElement(node)) return false;
  if (node.type === VersionAvailableAlert) return true;
  return hasBanner((node.props as { children?: ReactNode }).children);
}

beforeEach(() => {
  user.permissions = [];
});

describe("the dashboard's update banner", () => {
  it.each([[["admin.system"]], [["admin.system", "admin.mail"]], [["*"]]])(
    "is shown to %j, whom the version status answers",
    async (names) => {
      user.permissions = names.map((name) => ({ name, allow: true }));
      expect(hasBanner(await DashboardPage())).toBe(true);
    },
  );

  it.each([
    [["admin.mail"]],
    [["admin.mail", "module.access"]],
    [["nodes.manage"]],
    [["admin.users"]],
    [["admin.roles"]],
    [["admin.users", "admin.roles", "nodes.manage"]],
    [["projects.create"]],
    [[]],
  ])(
    "is not shown to %j, whom the version status does not answer",
    async (names) => {
      user.permissions = names.map((name) => ({ name, allow: true }));
      expect(hasBanner(await DashboardPage())).toBe(false);
    },
  );
});
