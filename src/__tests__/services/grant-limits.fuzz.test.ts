import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { HttpError } from "@/lib/api/errors";
import { gainedBeyond, random, randomEntries, randomNames, shown, type Random } from "../helpers/permission-fuzz";
import type { Held } from "@/lib/grant-rules";
import type { PermissionEntry } from "@/lib/api/types";

// The same as lib/grant-rules.fuzz, through the database and the services: a
// change the checks let through is made, and then everyone is read as the
// guards read them. Nobody may have gained what the one who made it does not
// hold. Roles are created in any order, are held by others too, and some hold
// the name of a role that is yet to be created.

const SEED = 20261215;
const ROUNDS = 150;
const ROLES = ["a", "b", "c", "d"];

let mongo: MongoMemoryServer;
let UserModel: typeof import("@/lib/db/models/user").UserModel;
let RoleModel: typeof import("@/lib/db/models/role").RoleModel;
let users: typeof import("@/lib/services/user.service");
let roles: typeof import("@/lib/services/role.service");
let limits: typeof import("@/lib/services/grant-limits");
let heldPermissions: typeof import("@/lib/services/permission-check").heldPermissions;

beforeAll(async () => {
  await mongoose.disconnect();
  global.mongooseConnection = { conn: null, promise: null };
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri();
  await (await import("@/lib/db/connection")).connectDB();
  UserModel = (await import("@/lib/db/models/user")).UserModel;
  RoleModel = (await import("@/lib/db/models/role")).RoleModel;
  await RoleModel.init();
  users = await import("@/lib/services/user.service");
  roles = await import("@/lib/services/role.service");
  limits = await import("@/lib/services/grant-limits");
  heldPermissions = (await import("@/lib/services/permission-check")).heldPermissions;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const ID = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId());
const [ACTOR, OTHER] = ID.map(String);

async function seed(r: Random, names: string[]) {
  await Promise.all([UserModel.collection.deleteMany({}), RoleModel.collection.deleteMany({})]);
  // One of them is missing: held by name, not there.
  const created = r.shuffled(ROLES).slice(0, 3);
  const at = new Date(0);
  await RoleModel.collection.insertMany(
    created.map((name) => ({ _id: new mongoose.Types.ObjectId(), name, permissions: randomEntries(r, names, 3), updatedAt: at })) as never[],
  );
  await UserModel.collection.insertMany(
    ID.map((_id, i) => ({
      _id,
      username: `u${i}`,
      email: `u${i}@test.local`,
      passwordHash: "x",
      enabled: true,
      roles: r.shuffled(ROLES).slice(0, r.pick([0, 2, 3, 4])),
      // Who changes something holds much of it: else every change is refused.
      permissions: [...(i === 0 && r.chance(0.25) ? [{ name: "*", allow: true }] : []), ...randomEntries(r, names, 1)],
      updatedAt: at,
    })) as never[],
  );
  return { created, missing: ROLES.find((name) => !created.includes(name))! };
}

const everyone = async () => (await Promise.all(ID.map((id) => heldPermissions(String(id))))) as Held[];
/** What a client may send: a name with a control character is refused, so mostly without. */
const sent = (r: Random, names: string[]): PermissionEntry[] =>
  randomEntries(r, r.chance(0.3) ? names : names.filter((n) => !/\p{Cc}/u.test(n)), 3);

describe("a change the checks let through gives no one what its maker does not hold", () => {
  it(`in ${ROUNDS} random worlds`, async () => {
    const r = random(SEED);
    const wrong: string[] = [];
    let made = 0;
    for (let round = 0; round < ROUNDS; round++) {
      // Three names at most: the roles and the change meet in them.
      const names = r.shuffled(randomNames(r)).slice(0, 3);
      const { created, missing } = await seed(r, names);
      const before = await everyone();
      let what: unknown;

      try {
        const kind = r.below(5);
        if (kind <= 2) {
          const id = r.chance(0.7) ? ACTOR : OTHER;
          const patch = {
            ...(r.chance(0.6) ? { roles: r.shuffled(created).slice(0, 1 + r.below(3)) } : {}),
            ...(r.chance(0.3) ? { permissions: sent(r, names) } : {}),
          };
          what = { user: id === ACTOR ? "actor" : "other", patch };
          await users.updateUser(id, patch, await limits.assertMayChangeUser(ACTOR, id, patch));
        } else if (kind === 3) {
          const role = (await RoleModel.findOne({ name: r.pick(created) }).lean())!;
          const patch = { permissions: sent(r, names) };
          what = { role: role.name, patch };
          await roles.updateRole(String(role._id), patch, await limits.assertMayChangeRole(ACTOR, String(role._id), patch));
        } else {
          const role = { name: r.pick([missing, missing.toUpperCase(), ` ${missing}`]), permissions: sent(r, names) };
          what = { newRole: role };
          await limits.assertMayChangeRole(ACTOR, null, role);
          await roles.createRole(role);
        }
      } catch (err) {
        if (err instanceof HttpError) continue; // refused
        throw err;
      }

      made++;
      const after = await everyone();
      after.forEach((held, i) => {
        const gained = gainedBeyond(before[0], before[i], held);
        if (gained.length > 0) {
          wrong.push(`round ${round}: user ${i} gained ${shown(gained)} by ${shown(what)}; before ${shown(before)}`);
        }
      });
    }
    expect(wrong, `${wrong.length} of ${made} changes`).toEqual([]);
    // Enough of the changes are allowed for this to say something.
    expect(made).toBeGreaterThan(ROUNDS / 10);
  });
});
