import { canonicalPermissionName, decidingPermission, mergePermissions } from "@/lib/permissions";
import type { PermissionEntry } from "@/lib/api/types";

// What a change to someone's permissions (or a role's) gives them, read the
// way the permissions are checked (see permissions): their own entries over
// their roles', allows and denials, wildcards, old names. Who hands something
// out must hold it themselves, in full. Pure: the admin pages use it to offer
// only what the server will allow; grant-limits enforces it.

/** What someone holds: their own entries, and their roles'. */
export interface Held {
  userPermissions: PermissionEntry[];
  rolePermissions: PermissionEntry[];
}

export const NOTHING: Held = { userPermissions: [], rolePermissions: [] };

/** Stands for every name under a wildcard that has no entry of its own (see decide). */
const FRESH = "\u0000";

/**
 * Whether `name` is the grant of one object (`server.read:<id>`,
 * `project.read:<key>`): given with what someone created, a mark of ownership,
 * and checked nowhere. It counts for what is handed out, not for rank.
 */
export function isObjectGrant(name: string): boolean {
  return name.includes(":");
}

function isWildcard(name: string): boolean {
  return name === "*" || name.endsWith(".*");
}

/** "project.*" → "project.", "*" → "". */
function scopeOf(wildcard: string): string {
  return wildcard === "*" ? "" : wildcard.slice(0, -1);
}

/** A name to ask about: one that has an entry, or (under) every name of a wildcard's that has none. */
interface Probe {
  name: string;
  under?: string;
}

/**
 * The names that tell everything one set allows apart from another's: each
 * name with an entry in either, and for each wildcard (and "*") a name under
 * it with none. A name with no entry is decided as that name of its closest
 * wildcard is.
 */
function probes(...sets: Held[]): Probe[] {
  const names = new Set<string>();
  const wildcards = new Set<string>(["*"]);
  for (const set of sets) {
    for (const e of [...set.userPermissions, ...set.rolePermissions]) {
      if (typeof e?.name !== "string") continue;
      const name = canonicalPermissionName(e.name);
      (isWildcard(name) ? wildcards : names).add(name);
    }
  }
  return [
    ...[...names].map((name) => ({ name })),
    ...[...wildcards].map((w) => ({ name: scopeOf(w) + FRESH, under: w })),
  ];
}

/**
 * The entry that decides a probe for `held`. Of the names under a wildcard
 * that have no entry, only the wildcards are asked: the name that stands for
 * them is one someone can enter too, and an entry of that name decides
 * nothing but that name.
 */
function decide(held: Held, probe: Probe): PermissionEntry | null {
  if (!probe.under) return decidingPermission(held.userPermissions, held.rolePermissions, probe.name);
  const wildcards = (entries: PermissionEntry[]) =>
    entries.filter((e) => typeof e?.name === "string" && isWildcard(e.name));
  return decidingPermission(
    wildcards(held.userPermissions),
    wildcards(held.rolePermissions),
    scopeOf(probe.under) + FRESH,
  );
}

/** The limit the deciding entry of `name` names (project.create's project count), or null for none. */
function limitOf(entry: PermissionEntry | null, name: string): number | null {
  if (!entry || entry.name !== name || entry.value == null) return null;
  const limit = parseInt(String(entry.value), 10);
  return isNaN(limit) || limit <= 0 ? null : limit;
}

/** Whether limit `a` lets someone do more than limit `b` (null: no limit). */
function looser(a: number | null, b: number | null): boolean {
  return b !== null && (a === null || a > b);
}

/** Something a change gives: a name (or every name under a wildcard), with the limit it then has. */
export interface Gain {
  name: string;
  /** The wildcard whose every name is given. */
  under?: string;
  limit: number | null;
}

/**
 * What `after` allows that `before` did not, or with a looser limit. A denial
 * taken away is a gain. `asker`'s names are asked about too: what a wildcard
 * gives under a name the asker has an entry for (a limit of theirs, say).
 */
export function gainsOf(before: Held, after: Held, asker: Held = NOTHING): Gain[] {
  const gains: Gain[] = [];
  for (const probe of probes(before, after, asker)) {
    const now = decide(after, probe);
    if (!now?.allow) continue;
    const was = decide(before, probe);
    const limit = probe.under ? null : limitOf(now, probe.name);
    if (!was?.allow || (!probe.under && looser(limit, limitOf(was, probe.name)))) {
      gains.push({ name: probe.name, ...(probe.under ? { under: probe.under } : {}), limit });
    }
  }
  return gains;
}

/**
 * Whether `actor` holds `gain` in full: the name with no tighter limit; for a
 * wildcard, every name under it, so no denial of theirs under it nor of "*".
 */
export function holdsGain(actor: Held, gain: Gain): boolean {
  const mine = decide(actor, gain);
  if (!mine?.allow) return false;
  if (gain.under) {
    const scope = scopeOf(gain.under);
    return !mergePermissions(actor.rolePermissions, actor.userPermissions).some(
      (p) => p.allow === false && (p.name === "*" || p.name.startsWith(scope)),
    );
  }
  return !looser(gain.limit, limitOf(mine, gain.name));
}

/** The gains of a change that `actor` does not hold in full (none: they may make it). */
export function gainsNotHeld(actor: Held, before: Held, after: Held): Gain[] {
  return gainsOf(before, after, actor).filter((g) => !holdsGain(actor, g));
}

/**
 * Whether `target` is allowed something `actor` does not hold in full: then
 * it is not the actor's to change. Grants of one object (isObjectGrant) do
 * not count: they say who created what, not who ranks above whom.
 */
export function holdsMoreThan(target: Held, actor: Held): boolean {
  return gainsNotHeld(actor, NOTHING, target).some((g) => !isObjectGrant(g.name));
}

/** Whether `held` allows everything there is: "*" with nothing under it denied, and no limit. */
export function holdsEverything(held: Held): boolean {
  return gainsNotHeld(held, NOTHING, { userPermissions: [{ name: "*", allow: true }], rolePermissions: [] }).length === 0;
}

/**
 * A role's name as the database looks it up (RoleModel trims and lowers the
 * names it is asked for): "BOSS" among someone's roles, from before names
 * were checked, gives them the role "boss".
 */
export function roleNameOf(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * What someone holds with `roleNames` and their own entries, as the guards
 * read it: roles as the database finds them (see roleNameOf), their entries
 * in the order of `roles` (by name, see permission-check's rolesInOrder).
 */
export function heldWith(
  userPermissions: PermissionEntry[],
  roleNames: string[],
  roles: ReadonlyMap<string, PermissionEntry[]>,
): Held {
  const names = new Set(roleNames.map(roleNameOf));
  return {
    userPermissions,
    rolePermissions: [...roles].filter(([name]) => names.has(name)).flatMap(([, perms]) => perms),
  };
}
