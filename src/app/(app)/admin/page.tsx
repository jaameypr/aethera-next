import { requireSession } from "@/lib/auth/guards";
import { getUserById } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import type { PermissionEntry } from "@/lib/api/types";
import { getLocalHost, LOCAL_HOST_ID } from "@/lib/hosts";
import {
  AdminDashboardClient,
  type KeylessServerView,
  type SharedFolderView,
} from "@/components/admin/admin-dashboard";
import {
  serversWithoutFolderKey,
  sharedFolderNames,
  type FolderServer,
} from "@/lib/services/server-folders.service";
import { getServerT } from "@/lib/i18n/server";
import { PageHeader } from "@/components/layout/page-header";
import { listNodes, localHostRow } from "@/lib/nodes/node.service";
import { getMaintenanceNotice } from "@/lib/services/maintenance";
import { serverHardening } from "@/host/rules/hardening";

export default async function AdminDashboardPage() {
  const session = await requireSession();
  const user = await getUserById(session.userId);
  if (!user || user.enabled === false) redirect("/login");

  const { t } = await getServerT();

  const allRoles = await listAllRoles();
  const userRoles = allRoles.filter((r) => user.roles.includes(r.name));
  const rolePermissions: PermissionEntry[] = userRoles.flatMap(
    (r) => r.permissions ?? [],
  );

  const canSystem =
    hasPermission(user.permissions ?? [], rolePermissions, "admin.system") ||
    hasPermission(user.permissions ?? [], rolePermissions, "admin.users");
  // The routing card of this machine is on this page too: nodes.manage opens it for that card alone.
  const canManageNodes = hasPermission(user.permissions ?? [], rolePermissions, "nodes.manage");

  if (!canSystem && !canManageNodes) redirect("/unauthorized");

  if (!canSystem) {
    // Nothing of the system is read for them, so nothing of it reaches their browser.
    return (
      <div className="space-y-8">
        <PageHeader title={t("admin.title")} />
        <AdminDashboardClient data={null} canViewSystem={false} canManageNodes />
      </div>
    );
  }

  // Moving the panel is for system admins only (the page and its routes need it too).
  const canMovePanel = hasPermission(user.permissions ?? [], rolePermissions, "admin.system");

  // Gather system data server-side
  let dockerHealth = null;
  let containers: unknown[] = [];
  const host = getLocalHost();
  try {
    dockerHealth = await host.system.health();
    containers = await host.containers.list({ all: true });
  } catch {
    // Docker may not be available in dev
  }

  const { total: totalMem, free: freeMem } = await host.system.memory();

  const systemData = {
    docker: dockerHealth,
    memory: { total: totalMem, free: freeMem, used: totalMem - freeMem },
    containers: JSON.parse(JSON.stringify(containers)),
    containerCount: {
      total: containers.length,
      running: (containers as { state: string }[]).filter(
        (c) => c.state === "running",
      ).length,
    },
    // This machine's own setting; each node's is on Admin → Nodes.
    serverHardening: serverHardening(),
  };

  // What each host has: shown once there are nodes besides this machine.
  const allNodes = await listNodes();
  const nodes = allNodes.filter((n) => n.state === "active");
  const hosts = nodes.length
    ? [
        await localHostRow().then((l) => ({
          id: l.id,
          name: null,
          online: true,
          switchedOff: l.switchedOff,
          capacity: l.capacity,
          serverCount: l.serverCount,
        })),
        ...nodes.map((n) => ({
          id: n.id,
          name: n.name,
          online: n.online,
          capacity: n.capacity,
          serverCount: n.serverCount,
        })),
      ]
    : [];

  // Servers of one host that share a folder name, from before the panel
  // refused that, and servers without their folder key: for system admins,
  // who can put them right.
  let sharedFolders: SharedFolderView[] = [];
  let keylessServers: KeylessServerView[] = [];
  if (canMovePanel) {
    const nodeNames = new Map(allNodes.map((n) => [n.id, n.name]));
    const hostName = (host: string) => (host === LOCAL_HOST_ID ? null : (nodeNames.get(host) ?? host));
    const view = (s: FolderServer) => ({
      name: s.name,
      label: `${s.projectKey}/${s.identifier}`,
      href: `/projects/${s.projectKey}/servers/${s.id}`,
      running: s.running,
    });
    try {
      sharedFolders = (await sharedFolderNames()).map((entry) => ({
        hostName: hostName(entry.host),
        folder: entry.folder,
        servers: entry.servers.map(view),
      }));
    } catch (err) {
      console.warn("[admin] The servers that share a folder name could not be read:", err);
    }
    try {
      keylessServers = (await serversWithoutFolderKey()).map((entry) => ({
        hostName: hostName(entry.host),
        folder: entry.folder,
        server: view(entry.server),
        heldBy: entry.heldBy ? `${entry.heldBy.projectKey}/${entry.heldBy.identifier}` : null,
      }));
    } catch (err) {
      console.warn("[admin] The servers without their folder key could not be read:", err);
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader title={t("admin.title")} description={t("admin.subtitle")} />
      <AdminDashboardClient
        data={systemData}
        canViewSystem
        hosts={hosts}
        canMovePanel={canMovePanel}
        canManageNodes={canManageNodes}
        maintenance={canMovePanel ? getMaintenanceNotice() : null}
        sharedFolders={sharedFolders}
        keylessServers={keylessServers}
      />
    </div>
  );
}
