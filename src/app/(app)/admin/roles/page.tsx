import { requirePermission } from "@/lib/auth/guards";
import { listAllRoles } from "@/lib/services/role.service";
import { AdminRolesPanel } from "@/components/admin/roles-panel";
import { adminOffer } from "@/lib/services/grant-limits";

export default async function AdminRolesPage() {
  // The admin area lets in any admin.* permission; this page lists what only admin.roles may see, as its API does.
  const session = await requirePermission("admin.roles");

  const [roles, offer] = await Promise.all([listAllRoles(), adminOffer(session.userId)]);

  return (
    <AdminRolesPanel
      initialRoles={JSON.parse(JSON.stringify(roles))}
      changeable={offer.roles}
      own={JSON.parse(JSON.stringify({ ...offer.self, onlySuperadmin: offer.onlySuperadmin }))}
    />
  );
}
