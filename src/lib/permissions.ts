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
  userPermissions: readonly PermissionEntry[],
  rolePermissions: readonly PermissionEntry[],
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

  // Check scoped wildcard (e.g., "project.*" matches "project.read"): the
  // longest one the name is under. One pass over the entries, whatever the
  // name: trying each of a long name's parts would take minutes.
  let scoped: PermissionEntry | null = null;
  for (const p of merged) {
    if (typeof p.name !== "string" || !p.name.endsWith(".*") || !name.startsWith(p.name.slice(0, -1))) continue;
    if (!scoped || p.name.length > scoped.name.length) scoped = p;
  }
  return scoped;
}

export function hasPermission(
  userPermissions: readonly PermissionEntry[],
  rolePermissions: readonly PermissionEntry[],
  permName: string,
): boolean {
  return decidingPermission(userPermissions, rolePermissions, permName)?.allow === true;
}

export function hasAnyPermission(
  userPermissions: readonly PermissionEntry[],
  rolePermissions: readonly PermissionEntry[],
  names: string[],
): boolean {
  return names.some((n) => hasPermission(userPermissions, rolePermissions, n));
}

export function hasScopedPermission(
  userPermissions: readonly PermissionEntry[],
  rolePermissions: readonly PermissionEntry[],
  pattern: string,
): boolean {
  return hasPermission(userPermissions, rolePermissions, pattern);
}

/** Someone's entries as they count: user-level over role-level, each under the name it is checked by. */
export function mergePermissions(
  rolePerms: readonly PermissionEntry[],
  userPerms: readonly PermissionEntry[],
): PermissionEntry[] {
  // User-level overrides role-level
  const map = levelOf(rolePerms);
  for (const [name, entry] of levelOf(userPerms)) map.set(name, entry);
  return Array.from(map.values());
}

/**
 * One level's entries (a user's own, or all of their roles'), each under the
 * name it is checked by. Within a level a later entry of the same name wins;
 * where an old name and the name it has now meet, a denial either ends in
 * wins, whichever came first (the two were once different permissions, so
 * neither "overrides" the other).
 */
function levelOf(perms: readonly PermissionEntry[]): Map<string, PermissionEntry> {
  // Per name, the last entry of each of its spellings, the latest at the end.
  const names = new Map<string, Map<string, PermissionEntry>>();
  for (const p of perms) {
    const name = canonicalPermissionName(p.name);
    const spellings = names.get(name) ?? new Map<string, PermissionEntry>();
    spellings.delete(p.name);
    spellings.set(p.name, name === p.name ? p : { ...p, name });
    names.set(name, spellings);
  }
  return new Map(
    [...names].map(([name, spellings]) => {
      const last = [...spellings.values()];
      return [name, last.find((e) => e.allow === false) ?? last[last.length - 1]];
    }),
  );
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
  userPermissions: readonly PermissionEntry[],
  rolePermissions: readonly PermissionEntry[],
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
