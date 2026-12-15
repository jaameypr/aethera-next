import { describe, it, expect, vi, beforeEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The admin area lets in admin.users, admin.roles, admin.system and
// nodes.manage. So each page in it asks for its own permission, the one its
// API asks for: who may open one admin page may not open the others.

const granted = vi.hoisted(() => ({ names: new Set<string>() }));
const asked = vi.hoisted(() => [] as string[]);
const modules = vi.hoisted(() => ({
  listInstalledModules: vi.fn(async () => [{ moduleId: "m1", savedConfig: { url: "internal" } }]),
  getInstalledModule: vi.fn(async () => ({ moduleId: "m1", savedConfig: { url: "internal" } })),
}));

vi.mock("@/lib/auth/guards", () => ({
  requirePermission: async (name: string) => {
    asked.push(name);
    if (!granted.names.has(name)) throw new Error("redirect /unauthorized");
    return { userId: "u1" };
  },
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/lib/services/module-manager.service", () => modules);
vi.mock("@/components/admin/modules-panel", () => ({ ModulesPanel: () => null }));
vi.mock("@/components/admin/module-detail-panel", () => ({ ModuleDetailPanel: () => null }));
vi.mock("@/lib/services/permission-check", () => ({
  checkPermission: async (_userId: string, name: string) => granted.names.has(name),
}));
const access = vi.hoisted(() => ({
  serversOpenTo: vi.fn(async () => ({ projects: ["net", "lobby"], servers: ["s9"] })),
}));
vi.mock("@/lib/services/server-access", () => access);
vi.mock("@/components/admin/panel-move-panel", () => ({ PanelMovePanel: () => null }));

import AdminModulesPage from "@/app/(app)/admin/modules/page";
import ModuleDetailPage from "@/app/(app)/admin/modules/[moduleId]/page";
import AdminPanelMovePage from "@/app/(app)/admin/panel-move/page";

const detail = () => ModuleDetailPage({ params: Promise.resolve({ moduleId: "m1" }) });

beforeEach(() => {
  granted.names.clear();
  asked.length = 0;
  vi.clearAllMocks();
});

describe("Admin → Modules", () => {
  it.each([["nodes.manage"], ["admin.mail"], ["admin.roles"], ["admin.users"], ["admin.system"]])(
    "shows no module to %s alone, in the list or one by one",
    async (permission) => {
      granted.names.add(permission);
      await expect(AdminModulesPage()).rejects.toThrow("redirect /unauthorized");
      await expect(detail()).rejects.toThrow("redirect /unauthorized");
      expect(asked).toEqual(["module.access", "module.access"]);
      expect(modules.listInstalledModules).not.toHaveBeenCalled();
      expect(modules.getInstalledModule).not.toHaveBeenCalled();
    },
  );

  it("shows the modules to module.access, as GET /api/modules does", async () => {
    granted.names.add("module.access");
    await AdminModulesPage();
    await detail();
    expect(modules.listInstalledModules).toHaveBeenCalledTimes(1);
    expect(modules.getInstalledModule).toHaveBeenCalledWith("m1");
  });
});

describe("Admin → System → Move this panel", () => {
  // admin.system opens it, but not Admin → Nodes, nor every project's servers: it links to those only for whoever may open them.
  async function viewer() {
    const page = (await AdminPanelMovePage()) as {
      props: { viewer: { canManageNodes: boolean; projects: string[]; servers: string[] } };
    };
    return page.props.viewer;
  }

  it("links admin.system alone to no nodes page", async () => {
    granted.names.add("admin.system");
    // What canAccessServer opens to the reader: its projects, and servers it was given on their own.
    expect(await viewer()).toEqual({ canManageNodes: false, projects: ["net", "lobby"], servers: ["s9"] });
    expect(access.serversOpenTo).toHaveBeenCalledWith("u1");
  });

  it("links admin.system with nodes.manage to the nodes page", async () => {
    granted.names.add("admin.system");
    granted.names.add("nodes.manage");
    expect((await viewer()).canManageNodes).toBe(true);
  });

  it.each([["nodes.manage"], ["admin.users"]])("is not opened for %s alone", async (permission) => {
    granted.names.add(permission);
    await expect(AdminPanelMovePage()).rejects.toThrow("redirect /unauthorized");
    expect(asked).toEqual(["admin.system"]);
  });
});

describe("every admin page", () => {
  const root = join(process.cwd(), "src/app/(app)/admin");
  const pages = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return pages(path);
      return name === "page.tsx" ? [relative(root, path).replace(/\\/g, "/")] : [];
    });

  // Admin → System checks for itself: admin.system or admin.users, or nodes.manage for the routing card alone.
  const OWN_CHECK = new Set(["page.tsx"]);

  it("asks for its own permission before it reads anything", () => {
    const found = pages(root).sort();
    expect(found).toEqual([
      "audit-log/page.tsx",
      "modules/[moduleId]/page.tsx",
      "modules/page.tsx",
      "nodes/page.tsx",
      "page.tsx",
      "panel-move/page.tsx",
      "roles/page.tsx",
      "users/page.tsx",
    ]);
    const unguarded = found.filter(
      (page) => !OWN_CHECK.has(page) && !/await requirePermission\("[\w.]+"\)/.test(readFileSync(join(root, page), "utf8")),
    );
    expect(unguarded).toEqual([]);
  });
});
