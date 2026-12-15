import { describe, it, expect } from "vitest";
import { gainsNotHeld, gainsOf, heldWith, holdsMoreThan, isObjectGrant, NOTHING, type Held } from "@/lib/grant-rules";
import { gainedBeyond, random, randomEntries, randomNames, shown, type Random } from "../helpers/permission-fuzz";
import type { PermissionEntry } from "@/lib/api/types";

// grant-rules works out what a change gives someone from a few names that
// stand for all; the guards ask hasPermission for one name at a time. Where
// the two disagree, someone is given what nobody meant to. Random sets
// (wildcards, denials, limits, old names, odd names, roles) say they agree:
// "no gain" from grant-rules must mean hasPermission answers nothing new.

const SEED = 20261215;
const ROUNDS = 3000;

interface World {
  roles: Map<string, PermissionEntry[]>;
  actor: Held;
  before: Held;
  after: Held;
}

function world(r: Random): World {
  const names = randomNames(r);
  // Roles created in any order; as the database's sorted answer, in the order of their names.
  const created = r.shuffled(["a", "b", "c", "d"]).map((name) => [name, randomEntries(r, names, 3)] as const);
  const roles = new Map([...created].sort(([a], [b]) => (a < b ? -1 : 1)));
  const someRoles = () => r.shuffled([...roles.keys(), "gone"]).slice(0, r.below(4));
  const held = () => heldWith(randomEntries(r, names, 4), someRoles(), roles);

  const before = held();
  // Often the one who changes themselves, and often a small change to what was there.
  const actor = r.chance(0.3) ? before : held();
  const after = r.chance(0.5)
    ? {
        userPermissions: [...before.userPermissions.filter(() => r.chance(0.7)), ...randomEntries(r, names, 2)],
        rolePermissions: r.chance(0.5) ? before.rolePermissions : heldWith([], someRoles(), roles).rolePermissions,
      }
    : held();
  return { roles, actor, before, after };
}

const message = (round: number, w: Partial<World>, names: string[]) =>
  `round ${round}: ${shown(names)} with ${shown({ actor: w.actor, before: w.before, after: w.after })}`;

describe("what grant-rules says of a change is what hasPermission answers after it", () => {
  it("no gain the actor does not hold: nothing new, and no looser limit", () => {
    const r = random(SEED);
    let passed = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const w = world(r);
      if (gainsNotHeld(w.actor, w.before, w.after).length > 0) continue;
      passed++;
      const names = gainedBeyond(w.actor, w.before, w.after);
      if (names.length > 0) expect.fail(message(round, w, names));
    }
    // Enough of the changes are allowed for this to say something.
    expect(passed).toBeGreaterThan(ROUNDS / 20);
  });

  it("no gain at all: nothing new", () => {
    const r = random(SEED + 1);
    for (let round = 0; round < ROUNDS; round++) {
      const { before, after } = world(r);
      if (gainsOf(before, after).length > 0) continue;
      const names = gainedBeyond(NOTHING, before, after);
      if (names.length > 0) expect.fail(message(round, { before, after }, names));
    }
  });

  it("a gain: something new (no one is refused for nothing)", () => {
    const r = random(SEED + 2);
    for (let round = 0; round < ROUNDS; round++) {
      const { before, after } = world(r);
      const gains = gainsOf(before, after);
      if (gains.length === 0) continue;
      if (gainedBeyond(NOTHING, before, after).length === 0) {
        expect.fail(message(round, { before, after }, gains.map((g) => g.name)));
      }
    }
  });

  it("who holds no more than the actor is allowed nothing the actor is not", () => {
    const r = random(SEED + 3);
    let passed = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const { actor, before: target } = world(r);
      if (holdsMoreThan(target, actor)) continue;
      passed++;
      // The grant of one object says who made it, not who ranks above whom.
      const names = gainedBeyond(actor, NOTHING, target).filter((n) => !isObjectGrant(n));
      if (names.length > 0) expect.fail(message(round, { actor, before: target }, names));
    }
    expect(passed).toBeGreaterThan(ROUNDS / 20);
  });
});
