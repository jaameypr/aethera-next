import { describe, it, expect, vi, beforeEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The admin area lets in admin.users, admin.roles, admin.system, admin.mail
// and nodes.manage. So each page in it asks for its own permission, the one
// its API asks for: who may open one admin page may not open the others.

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

import AdminModulesPage from "@/app/(app)/admin/modules/page";
import ModuleDetailPage from "@/app/(app)/admin/modules/[moduleId]/page";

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
