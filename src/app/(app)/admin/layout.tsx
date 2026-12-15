import { requireSession } from "@/lib/auth/guards";
import { getUserById } from "@/lib/services/user.service";
import { listAllRoles } from "@/lib/services/role.service";
import { redirect } from "next/navigation";
import { adminAccess } from "@/lib/permissions";
import type { PermissionEntry } from "@/lib/api/types";

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireSession();
  const user = await getUserById(session.userId);
  if (!user || user.enabled === false) redirect("/login");

  const allRoles = await listAllRoles();
  const userRoles = allRoles.filter((r) => user.roles.includes(r.name));
  const rolePermissions: PermissionEntry[] = userRoles.flatMap(
    (r) => r.permissions ?? [],
  );

  // Whoever may open one admin page gets in; every page asks for its own permission again.
  if (!adminAccess(user.permissions ?? [], rolePermissions).area) {
    redirect("/unauthorized");
  }

  return <>{children}</>;
}
