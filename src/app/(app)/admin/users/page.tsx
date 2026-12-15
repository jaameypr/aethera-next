import { requirePermission } from "@/lib/auth/guards";
import { checkPermission } from "@/lib/services/permission-check";
import { listAllUsers } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { getImportLimit, importTotals } from "@/lib/services/backup-imports.service";
import { AdminUsersPanel } from "@/components/admin/users-panel";
import { adminOffer } from "@/lib/services/grant-limits";

export default async function AdminUsersPage() {
  // The accounts, their mail addresses and what each imported: for who manages users.
  const session = await requirePermission("admin.users");
  const [users, roles, limit, canEditLimit, offer] = await Promise.all([
    listAllUsers(),
    listAllRoles(),
    getImportLimit(),
    // The import limit is a setting of the panel's.
    checkPermission(session.userId, "admin.system"),
    adminOffer(session.userId),
  ]);
  const totals = await importTotals(users.map((u) => String(u._id)));

  return (
    <AdminUsersPanel
      initialUsers={JSON.parse(JSON.stringify(users))}
      roles={JSON.parse(JSON.stringify(roles))}
      imports={{ limit, canEditLimit, totals }}
      offer={{
        selfId: offer.selfId,
        users: offer.users,
        givableRoles: offer.givableRoles,
        onlySuperadmin: offer.onlySuperadmin,
      }}
    />
  );
}
