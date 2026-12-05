import { requireSession } from "@/lib/auth/guards";
import { getUserById } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import type { PermissionEntry } from "@/lib/api/types";
import { getLocalHost } from "@/lib/hosts";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";
import { getServerT } from "@/lib/i18n/server";
import { PageHeader } from "@/components/layout/page-header";

export default async function AdminDashboardPage() {
  const session = await requireSession();
  const user = await getUserById(session.userId);
  if (!user) redirect("/login");

  const { t } = await getServerT();

  const allRoles = await listAllRoles();
  const userRoles = allRoles.filter((r) => user.roles.includes(r.name));
  const rolePermissions: PermissionEntry[] = userRoles.flatMap(
    (r) => r.permissions,
  );

  const canSystem =
    hasPermission(user.permissions, rolePermissions, "admin.system") ||
    hasPermission(user.permissions, rolePermissions, "admin.users");

  if (!canSystem) redirect("/unauthorized");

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
  };

  return (
    <div className="space-y-8">
      <PageHeader title={t("admin.title")} description={t("admin.subtitle")} />
      <AdminDashboardClient data={systemData} />
    </div>
  );
}
