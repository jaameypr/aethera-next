// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";

// The pages offer what the server allows, and say its refusals in the user's
// words: the members of a project (who manages whom, who makes admins), a
// server's access list (who gives what), the admin users and roles (whom the
// user may change, which roles they may give), and the way back from a
// server for who is not in its project.

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => "/",
}));

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const projectActions = vi.hoisted(() => ({
  addProjectMemberAction: vi.fn(),
  updateProjectMemberRoleAction: vi.fn(),
  removeProjectMemberAction: vi.fn(),
  searchUsersAction: vi.fn(async () => []),
}));
vi.mock("@/app/(app)/actions/projects", () => projectActions);
const serverActions = vi.hoisted(() => ({
  grantServerAccessAction: vi.fn(),
  updateServerAccessAction: vi.fn(),
  removeServerMemberAction: vi.fn(),
}));
vi.mock("@/app/(app)/actions/servers", () => serverActions);
const adminActions = vi.hoisted(() => ({
  createUserAction: vi.fn(),
  updateUserAction: vi.fn(),
  deleteUserAction: vi.fn(),
  enableUserAction: vi.fn(),
  disableUserAction: vi.fn(),
  resetUserPasswordAction: vi.fn(),
  setImportLimitAction: vi.fn(),
  createRoleAction: vi.fn(),
  updateRoleAction: vi.fn(),
  deleteRoleAction: vi.fn(),
}));
vi.mock("@/app/(app)/actions/admin", () => adminActions);

import { buildT, getTranslations } from "@/lib/i18n/index";
import { ProjectMembersPanel } from "@/components/projects/ProjectMembersPanel";
import { InviteMemberDialog } from "@/components/projects/InviteMemberDialog";
import { ServerAccessTab } from "@/components/servers/ServerAccessTab";
import { AdminUsersPanel } from "@/components/admin/users-panel";
import { AdminRolesPanel } from "@/components/admin/roles-panel";
import { SettingsTab, type ServerPlain } from "@/components/servers/tabs/SettingsTab";
import { crumbTrail } from "@/components/layout/crumbs";
import type { AdminRoleResponse, AdminUserResponse } from "@/lib/api/types";

const t = buildT(getTranslations("en"));
const ALL = ["server.start", "server.stop", "server.console", "server.files", "server.backups", "server.settings"];

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has none of these; the switches and selects use them.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------

describe("the project's members", () => {
  const members = [
    { userId: "a2", username: "admin-two", role: "admin" as const, serverAccess: [] },
    {
      userId: "m1",
      username: "manager",
      role: "manager" as const,
      serverAccess: [{ serverId: "s1", serverName: "Survival", permissions: ["server.console"] }],
    },
  ];
  const panel = (isOwner: boolean) =>
    render(
      <ProjectMembersPanel projectKey="proj" ownerUsername="owner" members={members} isAdmin isOwner={isOwner} />,
    );

  it("lets an admin change the members below them only, and make no admin", async () => {
    panel(false);
    const selects = screen.getAllByRole("combobox");
    expect(selects).toHaveLength(1);

    fireEvent.keyDown(selects[0], { key: "ArrowDown" });
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options).not.toContain(t("projects.members.roles.admin"));
    expect(options).toContain(t("projects.members.roles.viewer"));
  });

  it("lets the owner change admins too, and make admins", async () => {
    panel(true);
    const selects = screen.getAllByRole("combobox");
    expect(selects).toHaveLength(2);

    fireEvent.keyDown(selects[1], { key: "ArrowDown" });
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options).toContain(t("projects.members.roles.admin"));
  });

  it("says a refusal in the user's words", async () => {
    projectActions.updateProjectMemberRoleAction.mockResolvedValue({ refusal: "CHANGED_MEANWHILE" });
    panel(false);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: t("projects.members.roles.viewer") }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(t("accessRefusals.CHANGED_MEANWHILE")));
  });
});

describe("inviting a member", () => {
  const dialog = (canGrantAdmin: boolean) =>
    render(<InviteMemberDialog projectKey="proj" canGrantAdmin={canGrantAdmin} open onOpenChange={vi.fn()} />);

  it("offers no admin to an admin", () => {
    dialog(false);
    expect(screen.queryByText(t("projects.invite.roleAdmin"))).toBeNull();
    expect(screen.getByText(t("projects.invite.roleManager"))).toBeTruthy();
  });

  it("offers an admin to the owner", () => {
    dialog(true);
    expect(screen.getByText(t("projects.invite.roleAdmin"))).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------

describe("a server's access list", () => {
  const access = [
    { userId: "a1", username: "admin", permissions: ALL, ownerOnly: true },
    { userId: "b1", username: "bigger", permissions: ["server.console", "server.files"] },
    { userId: "s1", username: "smaller", permissions: ["server.console"] },
  ];
  const row = (username: string) => within(screen.getByText(username).closest(".justify-between") as HTMLElement);
  const chip = (scope: ReturnType<typeof row> | typeof screen, perm: string) =>
    scope.getByRole("button", { name: t(`servers.access.perm${perm}`) }) as HTMLButtonElement;
  const buttons = (username: string) => row(username).getAllByRole("button") as HTMLButtonElement[];

  it("offers who is not the owner only what they hold, and only for who holds no more", () => {
    render(<ServerAccessTab serverId="srv" access={access} isOwner={false} held={["server.settings", "server.console"]} />);

    const invite = within(screen.getByText(t("servers.access.cardTitle")).closest('[class*="border-info/30"]') as HTMLElement);
    expect(chip(invite, "Console").disabled).toBe(false);
    expect(chip(invite, "Files").disabled).toBe(true);

    expect(buttons("admin").every((b) => b.disabled)).toBe(true);
    expect(buttons("bigger").every((b) => b.disabled)).toBe(true);
    expect(chip(row("smaller"), "Console").disabled).toBe(false);
    expect(chip(row("smaller"), "Files").disabled).toBe(true);
    expect(buttons("smaller").at(-1)!.disabled).toBe(false);
  });

  it("offers the owner everything", () => {
    render(<ServerAccessTab serverId="srv" access={access} isOwner held={[]} />);
    expect(buttons("admin").every((b) => !b.disabled)).toBe(true);
    expect(buttons("bigger").every((b) => !b.disabled)).toBe(true);
  });

  it("says a refusal in the user's words", async () => {
    serverActions.updateServerAccessAction.mockResolvedValue({ refusal: "ACCESS_HOLDS_MORE" });
    render(<ServerAccessTab serverId="srv" access={access} isOwner={false} held={["server.settings", "server.console"]} />);
    fireEvent.click(chip(row("smaller"), "Console"));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(t("accessRefusals.ACCESS_HOLDS_MORE")));
  });
});

// ---------------------------------------------------------------------------

const role = (id: string, name: string): AdminRoleResponse =>
  ({ _id: id, name, description: "", permissions: [], createdAt: "", updatedAt: "" }) as AdminRoleResponse;
const account = (id: string, username: string, roles: string[]): AdminUserResponse =>
  ({ _id: id, username, email: `${username}@test.local`, enabled: true, roles, permissions: [] }) as unknown as AdminUserResponse;

describe("the admin users page", () => {
  const roles = [role("r1", "superadmin"), role("r2", "user")];
  const users = [account("me", "me", ["user"]), account("p1", "plain", ["user"]), account("s1", "boss", ["superadmin"])];
  const page = () =>
    render(
      <AdminUsersPanel
        initialUsers={users}
        roles={roles}
        imports={{ limit: 0, canEditLimit: false, totals: {} }}
        offer={{ selfId: "me", users: ["me", "p1"], givableRoles: ["user"] }}
      />,
    );
  const row = (username: string) => within(screen.getByText(username).closest(".gap-4") as HTMLElement);

  it("offers no switch for one's own account, and nothing for who holds more", () => {
    page();
    expect(row("me").getByRole("switch")).toHaveProperty("disabled", true);
    expect(row("plain").getByRole("switch")).toHaveProperty("disabled", false);
    expect((row("plain").getAllByRole("button") as HTMLButtonElement[]).every((b) => !b.disabled)).toBe(true);
    expect(row("boss").getByRole("switch")).toHaveProperty("disabled", true);
    expect((row("boss").getAllByRole("button") as HTMLButtonElement[]).every((b) => b.disabled)).toBe(true);
  });

  it("offers only the roles the user may give", () => {
    page();
    fireEvent.click(screen.getByRole("button", { name: t("admin.users.createUser") }));
    const dialog = within(screen.getByRole("dialog"));
    const box = (name: string) => dialog.getByText(name).parentElement!.querySelector("[role=checkbox]") as HTMLButtonElement;
    expect(box("superadmin").disabled).toBe(true);
    expect(box("user").disabled).toBe(false);
  });

  it("says a refusal in the user's words", async () => {
    adminActions.disableUserAction.mockResolvedValue({ refusal: "HOLDS_MORE" });
    page();
    fireEvent.click(row("plain").getByRole("switch"));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(t("accessRefusals.HOLDS_MORE")));
  });
});

describe("the admin roles page", () => {
  it("offers to change only the roles the user may change", () => {
    render(<AdminRolesPanel initialRoles={[role("r1", "superadmin"), role("r2", "user")]} changeable={["r2"]} />);
    const row = (name: string) => within(screen.getByText(name).closest(".gap-4") as HTMLElement);
    const actions = (name: string) => [
      row(name).getByTitle(t("common.edit")),
      row(name).getByTitle(t("common.delete")),
    ] as HTMLButtonElement[];
    expect(actions("superadmin").every((b) => b.disabled)).toBe(true);
    expect(actions("user").every((b) => !b.disabled)).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe("the way back from a server", () => {
  it("links the project in the breadcrumb only for who is in it", () => {
    const trail = (projects: { key: string; name: string }[]) =>
      crumbTrail({ pathname: "/projects/proj/servers/s1", projects, labels: { s1: "Survival" }, t, adminHome: false });

    expect(trail([])[1]).toEqual({ label: "proj", href: undefined });
    expect(trail([{ key: "proj", name: "Project" }])[1]).toEqual({ label: "Project", href: "/projects/proj" });
  });

  const SERVER = {
    _id: "s1",
    name: "Survival",
    status: "stopped",
    port: 25565,
    memory: 4096,
    version: "1.21.4",
    modLoader: "vanilla",
    javaVersion: "21",
    startOnBoot: false,
  } as ServerPlain;

  it.each([
    ["the project's page, for who is in it", true, "/projects/proj"],
    ["the dashboard, for who came by a grant on the server", false, "/dashboard"],
  ])("leads a deleted server to %s", async (_where, inProject, to) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    render(
      <SettingsTab
        server={SERVER}
        projectKey="proj"
        live={{ status: "stopped", restartPending: false, refresh: vi.fn() }}
        inProject={inProject}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: t("servers.settings.deleteServer") }));
    fireEvent.change(await screen.findByPlaceholderText("Survival"), { target: { value: "Survival" } });
    fireEvent.click(screen.getByRole("button", { name: t("servers.settings.deleteFinal") }));

    await waitFor(() => expect(push).toHaveBeenCalledWith(to));
  });
});
