import { requirePermission } from "@/lib/auth/guards";
import { listAllUsers } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { AdminUsersPanel } from "@/components/admin/users-panel";

export default async function AdminUsersPage() {
  // The admin area lets in any admin.* permission; this page lists what only admin.users may see, as its API does.
  await requirePermission("admin.users");

  const [users, roles] = await Promise.all([listAllUsers(), listAllRoles()]);

  return (
    <AdminUsersPanel
      initialUsers={JSON.parse(JSON.stringify(users))}
      roles={JSON.parse(JSON.stringify(roles))}
    />
  );
}
