import { canonicalPermissionName, decidingPermission, hasPermission } from "@/lib/permissions";
import { PERMISSION_DEFINITIONS } from "@/lib/permission-presets";
import type { PermissionEntry } from "@/lib/api/types";
import type { Held } from "@/lib/grant-rules";

// Random permission sets for the fuzz tests of what a change gives someone
// (lib/grant-rules.fuzz, services/grant-limits.fuzz), and the other side of
// the comparison: what hasPermission, which the guards ask, says they gained.
// Seeded: a failure names its round, and runs the same again.

/** A random number generator (mulberry32) that gives the same numbers for the same seed. */
export function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return {
    chance: (p: number) => next() < p,
    below,
    pick: <T>(list: readonly T[]): T => list[below(list.length)],
    shuffled<T>(list: readonly T[]): T[] {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i--) {
        const j = below(i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
}
export type Random = ReturnType<typeof random>;

/** Every permission the panel checks, and the old name of one. */
export const KNOWN = [...PERMISSION_DEFINITIONS.map((d) => d.name).filter((n) => !isWildcard(n)), "projects.create"];

const WILDCARDS = ["*", "project.*", "projects.*", "admin.*", "module.*", "files.*", "mine.*", "mine.deep.*"];
/** Names no permission has, some of them made to look like what a check asks by. */
const ODD = [
  "\u0000",
  "\u0000.*",
  "project.\u0000",
  "admin.\u0000",
  "mine.\u0000",
  "mine.deep.\u0000",
  "\u0001",
  "",
  ".",
  ".*",
  "..*",
  "*.*",
  "project.*.read",
  "__proto__",
  "constructor",
  "toString",
  "mine",
  "mine.one",
  "mine.deep.two",
  "project.read:key",
  "server.read:65f0c0ffee0000000000abcd",
];
const LIMITS = [undefined, undefined, undefined, null, 0, 1, 2, 5, "3", "none", -1];

function isWildcard(name: string): boolean {
  return name === "*" || name.endsWith(".*");
}

/** The names one round is about: few, so that the sets drawn from them meet in them. */
export function randomNames(r: Random): string[] {
  return [
    ...(r.chance(0.6) ? ["*"] : []),
    ...(r.chance(0.3) ? ["project.create", "projects.create"] : []),
    ...(r.chance(0.4) ? [r.pick(ODD)] : []),
    ...(r.chance(0.2) ? ["\u0000"] : []),
    r.pick(WILDCARDS),
    r.pick(KNOWN),
    r.pick(KNOWN),
  ];
}

export function randomEntries(r: Random, names: readonly string[], most: number): PermissionEntry[] {
  return Array.from({ length: r.below(most + 1) }, () => {
    const value = r.pick(LIMITS);
    return { name: r.pick(names), allow: r.chance(0.6), ...(value === undefined ? {} : { value }) } as PermissionEntry;
  });
}

/**
 * The names to ask hasPermission about: every known one, every one the sets
 * name, and one nobody has an entry for, alone and under each wildcard. (Not
 * the wildcards: they are entries, nothing is checked by such a name.)
 */
function namesToAsk(...sets: Held[]): string[] {
  const named = sets.flatMap((s) => [...s.userPermissions, ...s.rolePermissions]).map((e) => e.name);
  const under = [...WILDCARDS, ...named.filter(isWildcard)].map((w) => `${w === "*" ? "" : w.slice(0, -1)}nobody-knows-it`);
  return [...new Set([...KNOWN, ...named.filter((n) => !isWildcard(n)), ...under, "nobody.knows.this"])];
}

/** The limit `held` has on `name` (how many projects they may create), as the project service reads it; null: none. */
function limitOn(held: Held, name: string): number | null {
  const entry = decidingPermission(held.userPermissions, held.rolePermissions, name);
  if (!entry || entry.name !== canonicalPermissionName(name) || entry.value == null) return null;
  const limit = parseInt(String(entry.value), 10);
  return isNaN(limit) || limit <= 0 ? null : limit;
}

const has = (held: Held, name: string) => hasPermission(held.userPermissions, held.rolePermissions, name);

/** Whether `held` allows `name`, and with no tighter a limit than `limit`. */
const covers = (held: Held, name: string, limit: number | null) => {
  if (!has(held, name)) return false;
  const own = limitOn(held, name);
  return own === null || (limit !== null && limit <= own);
};

/** The names `after` allows (or allows more of) that neither `before` nor `actor` covers, as the guards decide. */
export function gainedBeyond(actor: Held, before: Held, after: Held): string[] {
  return namesToAsk(actor, before, after).filter((name) => {
    if (!has(after, name)) return false;
    const limit = limitOn(after, name);
    return !covers(before, name, limit) && !covers(actor, name, limit);
  });
}

/** A set as a message shows it (a NUL is written out). */
export const shown = (value: unknown) => JSON.stringify(value);
