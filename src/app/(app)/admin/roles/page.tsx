import { requirePermission } from "@/lib/auth/guards";
import { listAllRoles } from "@/lib/services/role.service";
import { AdminRolesPanel } from "@/components/admin/roles-panel";

export default async function AdminRolesPage() {
  // The admin area lets in any admin.* permission; this page lists what only admin.roles may see, as its API does.
  await requirePermission("admin.roles");

  const roles = await listAllRoles();

  return <AdminRolesPanel initialRoles={JSON.parse(JSON.stringify(roles))} />;
}
