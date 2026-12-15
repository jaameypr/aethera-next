import type { PermissionEntry } from "@/lib/api/types";

/**
 * Names a permission was once checked under, and the name it has now. A role
 * or user saved with the old name keeps what it was given: the old name is
 * read as the new one wherever a permission is checked.
 */
const LEGACY_NAMES: Record<string, string> = {
  // The project pages and the create service asked for "projects.create";
  // the permission list, its presets and POST /api/projects for "project.create".
  "projects.create": "project.create",
};

/** The name a permission is checked under (an old name read as the one it has now). */
export function canonicalPermissionName(name: string): string {
  return Object.hasOwn(LEGACY_NAMES, name) ? LEGACY_NAMES[name] : name;
}

/**
 * The entry that decides `permName` for someone (user-level over role-level):
 * the exact one, else "*", else the closest scoped wildcard ("project.*" for
 * "project.read"). Null when none does: not granted.
 */
export function decidingPermission(
  userPermissions: PermissionEntry[],
  rolePermissions: PermissionEntry[],
  permName: string,
): PermissionEntry | null {
  // Merge: user-level overrides role-level
  const merged = mergePermissions(rolePermissions, userPermissions);
  const name = canonicalPermissionName(permName);

  // Check exact match
  const exact = merged.find((p) => p.name === name);
  if (exact) return exact;

  // Check wildcard
  const wildcard = merged.find((p) => p.name === "*");
  if (wildcard) return wildcard;

  // Check scoped wildcard (e.g., "project.*" matches "project.read")
  const parts = name.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const pattern = parts.slice(0, i).join(".") + ".*";
    const scoped = merged.find((p) => p.name === pattern);
    if (scoped) return scoped;
  }

  return null;
}

export function hasPermission(
  userPermissions: PermissionEntry[],
  rolePermissions: PermissionEntry[],
  permName: string,
): boolean {
  return decidingPermission(userPermissions, rolePermissions, permName)?.allow === true;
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

/** Someone's entries as they count: user-level over role-level, each under the name it is checked by. */
export function mergePermissions(
  rolePerms: PermissionEntry[],
  userPerms: PermissionEntry[],
): PermissionEntry[] {
  const map = new Map<string, PermissionEntry>();
  const put = (p: PermissionEntry) => {
    const name = canonicalPermissionName(p.name);
    map.set(name, name === p.name ? p : { ...p, name });
  };
  rolePerms.forEach(put);
  // User-level overrides role-level
  userPerms.forEach(put);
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
