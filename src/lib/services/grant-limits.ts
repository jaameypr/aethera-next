import "server-only";

import { connectDB } from "@/lib/db/connection";
import { versionOf, type RecordVersion } from "@/lib/db/record-version";
import { UserModel } from "@/lib/db/models/user";
import { AccessRefusalError, badRequest, forbidden } from "@/lib/api/errors";
import { canonicalObjectId } from "@/lib/db/object-id";
import { gainsNotHeld, heldWith, holdsEverything, holdsMoreThan, NOTHING, type Held } from "@/lib/grant-rules";
import { rolesInOrder, type RoleRecord } from "@/lib/services/permission-check";
import type { PermissionEntry } from "@/lib/api/types";

// Who manages users (admin.users) or roles (admin.roles) hands out no more
// than they hold: those are not "*" (the "Administrator" preset is admin
// access without superadmin), and must not become it. For the admin actions
// and the user and role API routes alike (see grant-rules for how a change is
// read):
//
// - whatever a change newly allows someone (a permission given, a denial or a
//   role with one taken away, a looser limit; to a role: to it and to each of
//   its holders) is something the caller holds in full. Also on their own
//   account: no one lifts their own denials or limits.
// - a user (or role, or a role's holder) allowed something the caller does
//   not hold is not theirs to change, disable, delete or reset the password
//   of. Their own account is, short of enabling or disabling it.
// - only roles that exist are given; a role users hold keeps its name.
// - someone always holds everything: the last enabled account that does is
//   not deleted or disabled, and nothing is taken from it, not by its own
//   holder and not through a role. Nobody could give it back.
//
// A check and its write are made in one turn (see access-turns), so no other
// change comes between them, and nobody keeps someone else's change of them
// from going through by sending their own all the time.
//
// Each check also gives the version of the record it read: the write goes
// through only while the record is still that one. What the caller may do, and
// the record they change where it is their own (their account, a role they
// hold), come from one read of it: read twice, a caller demoted in between
// would be checked as who they were, and write over the demotion.
//
// Who holds everything may do the change whatever the record became: no
// version, or the one it is about could refuse it by changing something all
// the time. Not on their own account, nor on a role they hold: those say
// whether they still hold everything.

/** The version the write is conditioned on; undefined: whatever the record is by then. */
export type Checked = RecordVersion | undefined;

const NOT_HELD = "You can only grant permissions you hold yourself";
const HOLDS_MORE = "This holds permissions you do not hold yourself";

const notHeld = () => new AccessRefusalError(403, NOT_HELD, "GRANT_NOT_HELD");
const holdsMore = () => new AccessRefusalError(403, HOLDS_MORE, "HOLDS_MORE");
const lastSuperadmin = () =>
  new AccessRefusalError(409, "This is the last account that holds every permission", "LAST_SUPERADMIN");

/** Roles by name, with their entries, in the order they count in (see rolesInOrder). */
type Roles = ReadonlyMap<string, PermissionEntry[]>;

const byName = (roles: RoleRecord[]): Roles => new Map(roles.map((r) => [r.name, r.permissions ?? []]));

/** `roles` in the order rolesInOrder would give them: by name, as the database compares text (by its bytes). */
const inOrder = (roles: Roles): Roles =>
  new Map([...roles].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))));

interface UserRecord {
  _id: unknown;
  roles?: string[];
  permissions?: PermissionEntry[];
  enabled?: boolean;
  updatedAt?: Date;
  __v?: number;
}

function readUser(id: string): Promise<UserRecord | null> {
  return UserModel.findById(id).select("roles permissions enabled updatedAt __v").lean<UserRecord>().exec();
}

function heldBy(user: UserRecord, roles: Roles): Held {
  return heldWith(user.permissions ?? [], user.roles ?? [], roles);
}

/** Who makes a change: their account as read once, and what they hold by it. */
interface Actor {
  id: string;
  account: UserRecord;
  held: Held;
}

/** The caller; 403 for an account that is gone or disabled. */
async function readActor(actorId: string, roles: Roles): Promise<Actor> {
  const id = canonicalObjectId(actorId);
  const account = id ? await readUser(id) : null;
  if (!id || !account || account.enabled === false) throw forbidden();
  return { id, account, held: heldBy(account, roles) };
}

const superadmin = (user: UserRecord, roles: Roles) => user.enabled !== false && holdsEverything(heldBy(user, roles));

/** Every enabled account, the caller's first, as it was read. */
async function enabledAccounts(actor: Actor): Promise<UserRecord[]> {
  const others = await UserModel.find({ _id: { $ne: actor.id }, enabled: { $ne: false } })
    .select("roles permissions enabled")
    .lean<UserRecord[]>();
  return [actor.account, ...others];
}

/** Refuses that `target` is no longer (`stays` false) an enabled account holding everything, where no other is one. */
async function assertNotLastSuperadmin(actor: Actor, target: UserRecord, roles: Roles, stays: boolean): Promise<void> {
  if (stays || !superadmin(target, roles)) return;
  const accounts = await enabledAccounts(actor);
  if (!accounts.some((u) => String(u._id) !== String(target._id) && superadmin(u, roles))) throw lastSuperadmin();
}

/** What the write to `record` is conditioned on; `own`: the caller's account, or a role they hold. */
function checked(actor: Actor, record: UserRecord | RoleRecord, own: boolean): Checked {
  return !own && holdsEverything(actor.held) ? undefined : versionOf(record);
}

/** The version of a record that is not there: no record has it. */
const ABSENT: Checked = versionOf({});

/**
 * The most entries one list may have, and the longest name of one. Every name
 * sent is looked up among all the others, in the panel's one thread: without
 * a limit, one request could stop the panel for everyone, and once stored
 * each load of the admin pages would again. Who creates servers and projects
 * gathers two entries for each, and the dialog sends them all back.
 */
const MAX_ENTRIES = 1000;
const MAX_NAME_LENGTH = 256;

/** An entry as a refusal names it: its name (cut, without its control characters), or its place in the list. */
function labelOf(entry: unknown, index: number): string {
  const name = (entry as { name?: unknown } | null | undefined)?.name;
  if (typeof name !== "string" || !name.trim()) return `#${index + 1}`;
  const start = [...name.slice(0, 80)].slice(0, 40).join("").replace(/\p{Cc}/gu, "\uFFFD");
  return name.length > start.length ? `${start}…` : start;
}

/**
 * Permission entries as a client sent them: a list (of at most MAX_ENTRIES)
 * of entries with a name (one's own too, but no control characters, and not
 * endless), a yes or no, and a limit or none. Nothing else: what is checked
 * must read the same once it is saved, and the database keeps other values
 * (bytes, dates) as something else.
 */
function parseEntries(entries: unknown): PermissionEntry[] {
  const valid = (e: unknown) => {
    if (!e || typeof e !== "object") return false;
    const { name, allow, value } = e as Record<string, unknown>;
    return (
      typeof name === "string" &&
      name.length <= MAX_NAME_LENGTH &&
      !/\p{Cc}/u.test(name) &&
      typeof allow === "boolean" &&
      (value == null || typeof value === "string" || typeof value === "number")
    );
  };
  if (!Array.isArray(entries)) throw new AccessRefusalError(400, "Invalid permissions", "INVALID_PERMISSIONS");
  if (entries.length > MAX_ENTRIES) {
    throw new AccessRefusalError(400, `Too many permissions: at most ${MAX_ENTRIES}`, "TOO_MANY_PERMISSIONS", {
      limit: MAX_ENTRIES,
    });
  }
  const invalid = entries.findIndex((e) => !valid(e));
  if (invalid !== -1) {
    const entry = labelOf(entries[invalid], invalid);
    throw new AccessRefusalError(400, `Invalid permission: ${entry}`, "INVALID_PERMISSION", { entry });
  }
  return entries as PermissionEntry[];
}

function parseRoleNames(roles: unknown): string[] {
  if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string")) throw badRequest("Invalid roles");
  return roles as string[];
}

function parseId(id: unknown, what: string): string {
  const canonical = canonicalObjectId(id);
  if (!canonical) throw badRequest(`Invalid ${what} id`);
  return canonical;
}

/**
 * Whether `actorId` may create a user (`userId` null) or change one with
 * `patch` (its roles, permissions, enabled). 403 otherwise (with a refusal
 * code); a user that does not exist is left to the caller to answer.
 *
 * What `patch` names is saved, so it is checked: null is no roles and no
 * permissions, only undefined is "not changed".
 */
export async function assertMayChangeUser(
  actorId: string,
  userId: unknown,
  patch: { roles?: unknown; permissions?: unknown; enabled?: unknown } = {},
): Promise<Checked> {
  await connectDB();
  const roles = byName(await rolesInOrder());
  const actor = await readActor(actorId, roles);
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") throw badRequest("Invalid enabled");

  let target: UserRecord | null = null;
  let self = false;
  if (userId !== null) {
    const id = parseId(userId, "user");
    self = id === actor.id;
    target = self ? actor.account : await readUser(id);
    if (!target) return ABSENT;
    if (!self && holdsMoreThan(heldBy(target, roles), actor.held)) throw holdsMore();
    if (self && patch.enabled !== undefined && patch.enabled !== target.enabled) {
      throw new AccessRefusalError(403, "You cannot enable or disable your own account", "OWN_ACCOUNT");
    }
  }

  const beforeRoles = target?.roles ?? [];
  const afterRoles = patch.roles !== undefined ? parseRoleNames(patch.roles) : beforeRoles;
  const had = new Set(beforeRoles);
  if (afterRoles.some((name) => !had.has(name) && !roles.has(name))) {
    throw new AccessRefusalError(400, "There is no role of that name", "UNKNOWN_ROLE");
  }
  const afterPermissions = patch.permissions !== undefined ? parseEntries(patch.permissions) : (target?.permissions ?? []);

  const before = target ? heldBy(target, roles) : NOTHING;
  const after = heldWith(afterPermissions, afterRoles, roles);
  if (gainsNotHeld(actor.held, before, after).length > 0) throw notHeld();
  if (!target) return ABSENT;

  const enabledAfter = patch.enabled ?? target.enabled !== false;
  await assertNotLastSuperadmin(actor, target, roles, enabledAfter && holdsEverything(after));
  return checked(actor, target, self);
}

/**
 * Whether `actorId` may disable or enable (`toggle`), delete, or reset the
 * password of `userId`: not of someone allowed more than they hold; their own
 * account short of enabling or disabling it.
 */
export async function assertMayManageUser(
  actorId: string,
  userId: unknown,
  what: "toggle" | "delete" | "reset",
): Promise<Checked> {
  await connectDB();
  const roles = byName(await rolesInOrder());
  const actor = await readActor(actorId, roles);
  const id = parseId(userId, "user");
  const self = id === actor.id;
  const target = self ? actor.account : await readUser(id);
  if (!target) return ABSENT;

  if (self) {
    if (what === "toggle") {
      throw new AccessRefusalError(403, "You cannot enable or disable your own account", "OWN_ACCOUNT");
    }
  } else if (holdsMoreThan(heldBy(target, roles), actor.held)) {
    throw holdsMore();
  }
  await assertNotLastSuperadmin(actor, target, roles, what === "reset");
  return checked(actor, target, self);
}

/**
 * Whether `actorId` may create a role (`roleId` null), change it (`patch`:
 * its name, its permissions) or delete it (`remove`). The role and every user
 * holding it (or, created or renamed, holding its name already) must be the
 * caller's to change, and what the change newly allows the role or any of
 * them must be held by the caller in full. A role users hold keeps its name.
 * 403 otherwise; a role that does not exist is left to the caller to answer.
 */
export async function assertMayChangeRole(
  actorId: string,
  roleId: unknown,
  patch: { name?: unknown; permissions?: unknown } = {},
  remove = false,
): Promise<Checked> {
  await connectDB();
  const records = await rolesInOrder();
  const roles = byName(records);
  const actor = await readActor(actorId, roles);

  let current: RoleRecord | null = null;
  if (roleId !== null) {
    const id = parseId(roleId, "role");
    current = records.find((r) => String(r._id) === id) ?? null;
    if (!current) return ABSENT;
  }
  const currentEntries = current?.permissions ?? [];

  // The name as it is saved (the role service and its schema).
  if (patch.name !== undefined && typeof patch.name !== "string") throw badRequest("Invalid role name");
  const name = patch.name?.trim().toLowerCase();
  const newName = current ? (name !== undefined && name !== current.name ? name : undefined) : name;
  const permissions = remove
    ? []
    : patch.permissions !== undefined
      ? parseEntries(patch.permissions)
      : currentEntries;

  // The role by itself: what it allows now, and what the change gives it.
  const roleNow: Held = { userPermissions: [], rolePermissions: currentEntries };
  if (current && holdsMoreThan(roleNow, actor.held)) throw holdsMore();
  if (gainsNotHeld(actor.held, roleNow, { userPermissions: [], rolePermissions: permissions }).length > 0) throw notHeld();

  // Its holders: those of its name now, and of the name it is given.
  const names = [current?.name, newName].filter((n): n is string => !!n);
  const holds = (user: UserRecord) => names.some((n) => (user.roles ?? []).includes(n));
  const others = names.length
    ? await UserModel.find({ roles: { $in: names }, _id: { $ne: actor.id } }).select("roles permissions").lean<UserRecord[]>()
    : [];
  const holders = holds(actor.account) ? [...others, actor.account] : others;
  if (current && newName !== undefined && holders.some((u) => (u.roles ?? []).includes(current.name))) {
    throw new AccessRefusalError(409, "This role is assigned to users, so it cannot be renamed", "ROLE_IN_USE");
  }

  // Every role as it would be, where it would be in their order.
  const changed = new Map(roles);
  if (current && (remove || newName !== undefined)) changed.delete(current.name);
  const nameAfter = remove ? undefined : (newName ?? current?.name);
  if (nameAfter) changed.set(nameAfter, permissions);
  const after = inOrder(changed);
  for (const holder of holders) {
    const before = heldBy(holder, roles);
    if (holder !== actor.account && holdsMoreThan(before, actor.held)) throw holdsMore();
    if (gainsNotHeld(actor.held, before, heldBy(holder, after)).length > 0) throw notHeld();
  }

  // Whoever holds everything by this role, or no longer does by what it denies.
  const accounts = await enabledAccounts(actor);
  if (!accounts.some((u) => superadmin(u, after)) && accounts.some((u) => superadmin(u, roles))) throw lastSuperadmin();

  return current ? checked(actor, current, (actor.account.roles ?? []).includes(current.name)) : ABSENT;
}

/**
 * What the admin pages offer `actorId`, by the rules above: the users they
 * may change (themselves included), the roles they may give (every one the
 * caller holds in full) and the roles they may change; and what they hold
 * themselves, with whether they alone hold everything, for the pages to warn
 * of a change to it. The server checks each change again; this only keeps the
 * pages from offering what it refuses.
 */
export async function adminOffer(actorId: string): Promise<{
  selfId: string;
  users: string[];
  givableRoles: string[];
  roles: string[];
  self: { roles: string[]; permissions: PermissionEntry[] };
  onlySuperadmin: boolean;
}> {
  await connectDB();
  const records = await rolesInOrder();
  const roles = byName(records);
  const actor = await readActor(actorId, roles);

  const users = await UserModel.find().select("roles permissions enabled").lean<UserRecord[]>();
  const changeable = new Set(
    users.filter((u) => String(u._id) === actor.id || !holdsMoreThan(heldBy(u, roles), actor.held)),
  );
  const alone = (role: RoleRecord): Held => ({ userPermissions: [], rolePermissions: role.permissions ?? [] });

  return {
    selfId: actor.id,
    users: [...changeable].map((u) => String(u._id)),
    givableRoles: records.filter((r) => gainsNotHeld(actor.held, NOTHING, alone(r)).length === 0).map((r) => r.name),
    roles: records
      .filter(
        (r) =>
          !holdsMoreThan(alone(r), actor.held) &&
          users.every((u) => changeable.has(u) || !(u.roles ?? []).includes(r.name)),
      )
      .map((r) => String(r._id)),
    self: { roles: actor.account.roles ?? [], permissions: actor.account.permissions ?? [] },
    onlySuperadmin:
      superadmin(actor.account, roles) && !users.some((u) => String(u._id) !== actor.id && superadmin(u, roles)),
  };
}
