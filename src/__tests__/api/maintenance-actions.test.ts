import { describe, it, expect, beforeEach, vi } from "vitest";

// While the panel is in maintenance, no server action changes anything: each
// one that would is refused before it reaches a service.

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/guards", () => ({
  requireSession: vi.fn(async () => ({ userId: "65f000000000000000000001", roles: [] })),
  requirePermission: vi.fn(async () => ({ userId: "65f000000000000000000001", roles: [] })),
}));

// Every service an action could reach is an empty mock: reaching one throws
// "No … export is defined", never the maintenance refusal.
const trap = () => ({});
for (const mod of [
  "@/lib/services/user.service",
  "@/lib/services/role.service",
  "@/lib/services/backup-imports.service",
  "@/lib/services/module-manager.service",
  "@/lib/services/module-registry.service",
  "@/lib/services/project.service",
  "@/lib/services/server.service",
  "@/lib/services/blueprint.service",
  "@/lib/services/server-access",
  "@/lib/services/project-access",
  "@/lib/services/activity.service",
  "@/lib/nodes/node.service",
  "@/lib/db/connection",
]) {
  vi.doMock(mod, trap);
}

let maintenance: typeof import("@/lib/services/maintenance");

beforeEach(async () => {
  maintenance = await import("@/lib/services/maintenance");
  globalThis.aetheraMaintenance = {
    loaded: true,
    value: { since: new Date(), reason: "move", by: null },
  };
});

const MUTATING: Record<string, string[]> = {
  admin: [
    "createUserAction",
    "updateUserAction",
    "deleteUserAction",
    "enableUserAction",
    "disableUserAction",
    "resetUserPasswordAction",
    "setImportLimitAction",
    "createRoleAction",
    "updateRoleAction",
    "deleteRoleAction",
  ],
  modules: [
    "installModuleAction",
    "uninstallModuleAction",
    "startModuleAction",
    "stopModuleAction",
    "reinstallModuleAction",
    "updateModuleAction",
    "updateModuleConfigAction",
    "updateModulePublicUrlAction",
    "provisionModuleApiKeyAction",
  ],
  profile: ["changePasswordAction"],
  projects: [
    "createProjectAction",
    "renameProjectAction",
    "deleteProjectAction",
    "addProjectMemberAction",
    "updateProjectMemberRoleAction",
    "removeProjectMemberAction",
  ],
  servers: [
    "createServerAction",
    "startServerAction",
    "stopServerAction",
    "recreateServerAction",
    "deleteServerAction",
    "updateServerAction",
    "sendConsoleCommandAction",
    "grantServerAccessAction",
    "removeServerMemberAction",
    "updateServerAccessAction",
    "createBlueprintAction",
    "deleteBlueprintAction",
    "updateBlueprintAction",
    "initializeBlueprintAction",
  ],
};

async function actions(file: string): Promise<Record<string, (...args: unknown[]) => Promise<unknown>>> {
  switch (file) {
    case "admin":
      return (await import("@/app/(app)/actions/admin")) as never;
    case "modules":
      return (await import("@/app/(app)/actions/modules")) as never;
    case "profile":
      return (await import("@/app/(app)/actions/profile")) as never;
    case "projects":
      return (await import("@/app/(app)/actions/projects")) as never;
    default:
      return (await import("@/app/(app)/actions/servers")) as never;
  }
}

describe("server actions in maintenance", () => {
  for (const [file, names] of Object.entries(MUTATING)) {
    it(`refuses every action of ${file} that changes something, before any service`, async () => {
      const mod = await actions(file);
      for (const name of names) {
        expect(typeof mod[name], name).toBe("function");
        const args = [{ serverId: "x", projectKey: "p", input: {}, newPassword: "longenough1" }, {}];
        await expect(mod[name](...args), name).rejects.toThrow(/maintenance/i);
      }
    });
  }

  it("knows no other action that changes something (a new one must be listed here and guarded)", async () => {
    const reading: Record<string, string[]> = {
      modules: ["getModuleCatalogAction", "getInstalledModulesAction", "checkModuleHealthAction"],
      projects: ["searchUsersAction"],
      servers: [
        "fetchLogsAction",
        "resolvePackAction",
        "lookupPackModAction",
        "listHostsAction",
        "checkPortAction",
        "checkRouteNameAction",
        "listBlueprintsAction",
      ],
    };
    for (const file of Object.keys(MUTATING)) {
      const mod = await actions(file);
      const known = new Set([...(MUTATING[file] ?? []), ...(reading[file] ?? [])]);
      const exported = Object.keys(mod).filter((k) => typeof mod[k] === "function");
      expect(exported.filter((name) => !known.has(name)), file).toEqual([]);
    }
  });

  it("lets them through once maintenance ended", async () => {
    maintenance.forgetMaintenance();
    const mod = await actions("modules");
    const err = await mod.startModuleAction("discord").catch((e: unknown) => e);
    // It went on to the module service (mocked empty here).
    expect(String(err)).toMatch(/"startModule" export/);
  });
});
