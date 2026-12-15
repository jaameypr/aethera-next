import { mergePermissions } from "@/lib/permissions";
import type { PermissionEntry } from "@/lib/api/types";

// What a change to someone's permissions (or a role's) gives them, read the
// way the permissions are checked (see permissions): their own entries over
// their roles', allows and denials, wildcards, old names. Who hands something
// out must hold it themselves, in full. Pure: the admin pages use it to offer
// only what the server will allow; grant-limits enforces it.

/** What someone holds: their own entries, and their roles'. Never changed once made: it is read once (see readingOf). */
export interface Held {
  readonly userPermissions: readonly PermissionEntry[];
  readonly rolePermissions: readonly PermissionEntry[];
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

/**
 * What someone holds, merged as it counts (mergePermissions), and laid out so
 * that each question is one look: a check asks about every name of everyone
 * it is about, and a request may send 1000 of them.
 */
interface Reading {
  /** The entry of each name. */
  entries: ReadonlyMap<string, PermissionEntry>;
  /** How long the scopes of their wildcards are ("project." for "project.*"), each length once, the longest first. */
  scopeLengths: readonly number[];
  /** The names denied, sorted: those under one scope stand side by side. */
  denied: readonly string[];
}

const readings = new WeakMap<Held, Reading>();

/** `held` as read once, however often a check asks. */
function readingOf(held: Held): Reading {
  const known = readings.get(held);
  if (known) return known;

  const entries = new Map<string, PermissionEntry>();
  const scopeLengths = new Set<number>();
  const denied: string[] = [];
  for (const entry of mergePermissions(held.rolePermissions, held.userPermissions)) {
    const { name } = entry;
    if (typeof name !== "string") continue;
    entries.set(name, entry);
    if (name.endsWith(".*")) scopeLengths.add(name.length - 1);
    if (entry.allow === false) denied.push(name);
  }
  const reading: Reading = {
    entries,
    scopeLengths: [...scopeLengths].sort((a, b) => b - a),
    denied: denied.sort(),
  };
  readings.set(held, reading);
  return reading;
}

/** The entry of the closest wildcard `name` is under: the longest. */
function closestWildcard(reading: Reading, name: string): PermissionEntry | null {
  for (const length of reading.scopeLengths) {
    if (length > name.length || name[length - 1] !== ".") continue;
    const entry = reading.entries.get(name.slice(0, length) + "*");
    if (entry) return entry;
  }
  return null;
}

/** Whether any name that starts with `scope` is denied. */
function deniesUnder(reading: Reading, scope: string): boolean {
  const { denied } = reading;
  let low = 0;
  let high = denied.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (denied[middle] < scope) low = middle + 1;
    else high = middle;
  }
  return low < denied.length && denied[low].startsWith(scope);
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
    for (const name of readingOf(set).entries.keys()) (isWildcard(name) ? wildcards : names).add(name);
  }
  return [
    ...[...names].map((name) => ({ name })),
    ...[...wildcards].map((w) => ({ name: scopeOf(w) + FRESH, under: w })),
  ];
}

/**
 * The entry that decides a probe for `held`, as decidingPermission finds it:
 * the name's own, else "*", else the closest wildcard. Of the names under a
 * wildcard that have no entry, only the wildcards are asked: the name that
 * stands for them is one someone can enter too, and an entry of that name
 * decides nothing but that name.
 */
function decide(held: Held, probe: Probe): PermissionEntry | null {
  const reading = readingOf(held);
  return (
    (probe.under === undefined ? reading.entries.get(probe.name) : undefined) ??
    reading.entries.get("*") ??
    closestWildcard(reading, probe.name)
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
    const reading = readingOf(actor);
    return reading.entries.get("*")?.allow !== false && !deniesUnder(reading, scopeOf(gain.under));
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

const EVERYTHING: Held = { userPermissions: [{ name: "*", allow: true }], rolePermissions: [] };

/** Whether `held` allows everything there is: "*" with nothing under it denied, and no limit. */
export function holdsEverything(held: Held): boolean {
  return gainsNotHeld(held, NOTHING, EVERYTHING).length === 0;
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
