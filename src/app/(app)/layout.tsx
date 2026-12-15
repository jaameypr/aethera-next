export const dynamic = "force-dynamic";

import { Fragment } from "react";
import { requireSession } from "@/lib/auth/guards";
import { getUserById } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { listProjects } from "@/lib/services/project.service";
import { getModuleSidebarItems } from "@/lib/services/module-manager.service";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/layout/app-shell";
import { TokenRefresher } from "@/components/auth/token-refresher";
import { MaintenanceBanner } from "@/components/layout/maintenance-banner";
import { getMaintenanceNotice } from "@/lib/services/maintenance";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { hasAnyNetwork } from "@/lib/networks/network-access";
import type { CurrentUserResponse, PermissionEntry } from "@/lib/api/types";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  const user = await getUserById(session.userId);
  if (!user) redirect("/login");

  const [allRoles, projectDocs] = await Promise.all([
    listAllRoles(),
    listProjects(session.userId),
  ]);
  const userRoles = allRoles.filter((r) => user.roles.includes(r.name));
  const rolePermissions: PermissionEntry[] = userRoles.flatMap((r) => r.permissions);

  const isAdmin = hasAnyPermission(user.permissions, rolePermissions, [
    "admin.users",
    "admin.roles",
    "admin.system",
    "admin.mail",
  ]);
  const canViewAuditLog = hasPermission(
    user.permissions,
    rolePermissions,
    "admin.system",
  );
  const canManageNodes = hasPermission(user.permissions, rolePermissions, "nodes.manage");
  // Networks: for who may make one, and for whoever owns or belongs to one
  // (a global admin who is in none and cannot make one has nothing to see there).
  const showNetworks =
    hasPermission(user.permissions, rolePermissions, "networks.create") ||
    (await hasAnyNetwork(session.userId));
  // While the panel moves (or a restore waits to be checked) every page says so.
  const maintenance = getMaintenanceNotice();

  const moduleSidebar = isAdmin ? await getModuleSidebarItems().catch(() => []) : [];
  const projects = projectDocs.map((p) => ({
    _id: p._id.toString(),
    key: p.key,
    name: p.name,
  }));

  const currentUser: CurrentUserResponse = {
    _id: user._id.toString(),
    username: user.username,
    email: user.email,
    enabled: user.enabled,
    roles: userRoles.map((r) => ({
      _id: r._id.toString(),
      name: r.name,
      description: r.description,
      permissions: r.permissions,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
    permissions: user.permissions,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };

  return (
    // The keyed Fragment is deliberate. AppShell is a client component, so it
    // can still be loading when hydration reaches it and React suspends on it.
    // Next renders this layout inside a children array, and the React build
    // vendored by Next 16.1 replays a suspended fiber from such an array
    // without its place in the useId tree: every id below it (all the Radix
    // menus in the shell) then differs from the server HTML. The Fragment
    // takes the array slot, so the shell is an only child and keeps its ids.
    <Fragment key="shell">
      <AppShell
        currentUser={currentUser}
        projects={projects}
        moduleItems={moduleSidebar}
        isAdmin={isAdmin}
        canViewAuditLog={canViewAuditLog}
        canManageNodes={canManageNodes}
        showNetworks={showNetworks}
      >
        <TokenRefresher />
        <MaintenanceBanner notice={maintenance} canManage={canViewAuditLog} />
        {children}
      </AppShell>
    </Fragment>
  );
}
