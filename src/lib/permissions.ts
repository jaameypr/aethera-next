import type { PermissionEntry } from "@/lib/api/types";

export function hasPermission(
  userPermissions: PermissionEntry[],
  rolePermissions: PermissionEntry[],
  permName: string,
): boolean {
  // Merge: user-level overrides role-level
  const merged = mergePermissions(rolePermissions, userPermissions);

  // Check exact match
  const exact = merged.find((p) => p.name === permName);
  if (exact) return exact.allow;

  // Check wildcard
  const wildcard = merged.find((p) => p.name === "*");
  if (wildcard) return wildcard.allow;

  // Check scoped wildcard (e.g., "project.*" matches "project.read")
  const parts = permName.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const pattern = parts.slice(0, i).join(".") + ".*";
    const scoped = merged.find((p) => p.name === pattern);
    if (scoped) return scoped.allow;
  }

  return false;
}

export function hasAnyPermission(
  userPermissions: PermissionEntry[],
  rolePermissions: PermissionEntry[],
  names: string[],
): boolean {
  return names.some((n) => hasPermission(userPermissions, rolePermissions, n));
}

export function hasScopedPermission(
  userPermissions: PermissionEntry[],
  rolePermissions: PermissionEntry[],
  pattern: string,
): boolean {
  return hasPermission(userPermissions, rolePermissions, pattern);
}

function mergePermissions(
  rolePerms: PermissionEntry[],
  userPerms: PermissionEntry[],
): PermissionEntry[] {
  const map = new Map<string, PermissionEntry>();
  for (const p of rolePerms) {
    map.set(p.name, p);
  }
  // User-level overrides role-level
  for (const p of userPerms) {
    map.set(p.name, p);
  }
  return Array.from(map.values());
}

/**
 * Which admin pages someone may open. The admin area (its layout) lets in
 * whoever may open one of them; each page asks for its own permission again,
 * and the sidebar offers only these. Keep each entry in step with its page.
 */
export interface AdminAccess {
  /** The admin area at all. */
  area: boolean;
  /** Admin → System (`/admin`, its own check): all of it, or the routing card alone for `nodes.manage`. */
  system: boolean;
  users: boolean;
  roles: boolean;
  modules: boolean;
  nodes: boolean;
  auditLog: boolean;
}

export function adminAccess(
  userPermissions: PermissionEntry[],
  rolePermissions: PermissionEntry[],
): AdminAccess {
  const has = (name: string) => hasPermission(userPermissions, rolePermissions, name);
  const users = has("admin.users");
  const roles = has("admin.roles");
  const system = has("admin.system");
  const nodes = has("nodes.manage");
  // admin.mail is not among them: no page belongs to it, so it would find an
  // empty area, and /admin would send it to /unauthorized.
  const area = users || roles || system || nodes;
  return {
    area,
    system: system || users || nodes,
    users,
    roles,
    // module.access alone opens the modules through their API, not the admin area.
    modules: area && has("module.access"),
    nodes,
    auditLog: system,
  };
}
