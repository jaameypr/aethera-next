import { requirePermission } from "@/lib/auth/guards";
import { connectDB } from "@/lib/db/connection";
import { RoleModel } from "@/lib/db/models/role";
import { UserModel } from "@/lib/db/models/user";
import { hasPermission } from "@/lib/permissions";
import { listAllUsers } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { getImportLimit, importTotals } from "@/lib/services/backup-imports.service";
import { AdminUsersPanel } from "@/components/admin/users-panel";
import { adminOffer } from "@/lib/services/grant-limits";

/** Whether the user may change the panel's settings (the import limit is one). */
async function maySetLimit(userId: string): Promise<boolean> {
  await connectDB();
  const user = await UserModel.findById(userId).select("roles permissions").lean();
  if (!user) return false;
  const roles = await RoleModel.find({ name: { $in: user.roles } }).lean();
  return hasPermission(user.permissions, roles.flatMap((r) => r.permissions), "admin.system");
}

export default async function AdminUsersPage() {
  // The accounts, their mail addresses and what each imported: for who manages users.
  const session = await requirePermission("admin.users");
  const [users, roles, limit, canEditLimit, offer] = await Promise.all([
    listAllUsers(),
    listAllRoles(),
    getImportLimit(),
    maySetLimit(session.userId),
    adminOffer(session.userId),
  ]);
  const totals = await importTotals(users.map((u) => String(u._id)));

  return (
    <AdminUsersPanel
      initialUsers={JSON.parse(JSON.stringify(users))}
      roles={JSON.parse(JSON.stringify(roles))}
      imports={{ limit, canEditLimit, totals }}
      offer={{ selfId: offer.selfId, users: offer.users, givableRoles: offer.givableRoles }}
    />
  );
}
