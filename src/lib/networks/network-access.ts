import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { UserModel } from "@/lib/db/models/user";
import { HttpError } from "@/lib/api/errors";
import { accountIsOpen } from "./account";
import { objectIdOf } from "./ids";
import { isNetworkKey } from "./names";
import {
  NETWORK_PERMISSIONS,
  NETWORK_ROLES,
  isNetworkMemberRole,
  networkPermissionsOf,
  type NetworkPermission,
  type NetworkRole,
} from "./permissions";

/**
 * A user's access to a network (#57): the user's role there and what it
 * allows. It comes from the network's owner and members only, never from the
 * user's global roles or permissions, so a global admin (even `*`) who is not
 * a member has none (Ruling 4). An account that is gone or disabled has none.
 */
export interface NetworkAccess {
  id: string;
  key: string;
  name: string;
  role: NetworkRole;
  permissions: ReadonlySet<NetworkPermission>;
}

/** A network in the list of a user's networks, with the user's role in it. */
export interface NetworkListRow {
  id: string;
  key: string;
  name: string;
  description: string;
  role: NetworkRole;
}

type AccessDoc = Pick<INetwork, "_id" | "key" | "name" | "owner"> & Partial<Pick<INetwork, "members" | "description">>;

/** The user's role in the network: owner, a member's known role, or none. Ids compare as ObjectIds. */
function roleIn(doc: AccessDoc, uid: mongoose.Types.ObjectId): NetworkRole | null {
  if (uid.equals(doc.owner)) return "owner";
  const member = (doc.members ?? []).find((m) => uid.equals(m.userId));
  return member && isNetworkMemberRole(member.role) ? member.role : null;
}

/** The networks a user owns or is a member of. */
function openTo(uid: mongoose.Types.ObjectId) {
  return { $or: [{ owner: uid }, { "members.userId": uid }] };
}

/**
 * Part of the filter of a write to a network: it matches only while `uid`
 * holds `permission` there, as owner or by its role. A route checks the
 * right once, some moments before the write; with this the right holds at
 * the write itself, so a request under way does not outlive its right.
 */
export function whileHolding(uid: mongoose.Types.ObjectId, permission: NetworkPermission) {
  const roles = NETWORK_ROLES.filter((role) => networkPermissionsOf(role).has(permission));
  return { $or: [{ owner: uid }, { members: { $elemMatch: { userId: uid, role: { $in: roles } } } }] };
}

/** The access of an open account to the one network `which` names; null without one. */
async function accessTo(
  which: { key: string } | { _id: mongoose.Types.ObjectId },
  uid: mongoose.Types.ObjectId,
): Promise<NetworkAccess | null> {
  await connectDB();
  if (!(await accountIsOpen(uid.toString()))) return null;
  const doc = await NetworkModel.findOne({ ...which, ...openTo(uid) })
    .select("_id key name owner members")
    .lean<AccessDoc>();
  if (!doc) return null;
  const role = roleIn(doc, uid);
  if (!role) return null;
  return { id: doc._id.toString(), key: doc.key, name: doc.name, role, permissions: networkPermissionsOf(role) };
}

/**
 * The user's access to the network with this key; null for a key that is
 * not one, an id that is not a user's, an account that is gone or disabled,
 * a network that is not there, and a user who is neither its owner nor a
 * member. It never reads the user's roles or permissions.
 */
export async function resolveNetworkAccess(key: string, userId: string): Promise<NetworkAccess | null> {
  const uid = objectIdOf(userId);
  return isNetworkKey(key) && uid ? accessTo({ key }, uid) : null;
}

/** The user's access to the network with this id, by the same rules. */
export async function resolveNetworkAccessById(networkId: string, userId: string): Promise<NetworkAccess | null> {
  const _id = objectIdOf(networkId);
  const uid = objectIdOf(userId);
  return _id && uid ? accessTo({ _id }, uid) : null;
}

/** The access, if it holds `permission`: else 404 without one, 403 without the permission. */
function demand(access: NetworkAccess | null, permission: NetworkPermission): NetworkAccess {
  if (!access) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  if (!access.permissions.has(permission)) throw new HttpError(403, "Insufficient permissions", "NETWORK_FORBIDDEN");
  return access;
}

/**
 * The user's access, if it holds `permission` in the network. Who has no
 * access gets 404, as if the network were not there (a 403 would tell a
 * stranger that the key exists); a member without the permission gets 403.
 */
export async function assertNetworkPermission(
  key: string,
  userId: string,
  permission: NetworkPermission,
): Promise<NetworkAccess> {
  return demand(await resolveNetworkAccess(key, userId), permission);
}

/** The same by the network's id, asked again now: before a change, and when the change's write matched nothing. */
export async function assertStillHolding(
  networkId: string,
  userId: string,
  permission: NetworkPermission,
): Promise<NetworkAccess> {
  return demand(await resolveNetworkAccessById(networkId, userId), permission);
}

/**
 * The networks a user owns or is a member of, with the user's role, by name
 * (whatever its case); none for an account that is gone or disabled.
 */
export async function networksOpenTo(userId: string): Promise<NetworkListRow[]> {
  const uid = objectIdOf(userId);
  if (!uid || !(await accountIsOpen(userId))) return [];
  await connectDB();
  const docs = await NetworkModel.find(openTo(uid))
    .select("_id key name description owner members")
    .collation({ locale: "en", strength: 2 })
    .sort({ name: 1, key: 1 })
    .lean<AccessDoc[]>();
  return docs.flatMap((doc) => {
    const role = roleIn(doc, uid);
    return role
      ? [{ id: doc._id.toString(), key: doc.key, name: doc.name, description: doc.description ?? "", role }]
      : [];
  });
}

/** Whether a user owns or is a member of any network (the nav entry); never with an account that is gone or disabled. */
export async function hasAnyNetwork(userId: string): Promise<boolean> {
  const uid = objectIdOf(userId);
  if (!uid || !(await accountIsOpen(userId))) return false;
  await connectDB();
  return !!(await NetworkModel.exists(openTo(uid)));
}

/** A network as its page shows it: the record, the user's role and permissions, and its owner. */
export interface NetworkView {
  id: string;
  key: string;
  name: string;
  description: string;
  cloudnetVersion: string | null;
  createdAt: string;
  role: NetworkRole;
  permissions: NetworkPermission[];
  owner: { userId: string; username: string };
}

/**
 * The network for a user with access to it, read again now. Built field by
 * field: the cluster id is never selected and never in it.
 */
export async function networkView(access: NetworkAccess): Promise<NetworkView> {
  await connectDB();
  const doc = await NetworkModel.findById(access.id)
    .select("_id key name description cloudnetVersion createdAt owner")
    .lean<Pick<INetwork, "_id" | "key" | "name" | "description" | "cloudnetVersion" | "createdAt" | "owner">>();
  if (!doc) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  const ownerId = doc.owner.toString();
  const owner = await UserModel.findById(ownerId).select("username").lean<{ username: string }>();
  return {
    id: doc._id.toString(),
    key: doc.key,
    name: doc.name,
    description: doc.description ?? "",
    cloudnetVersion: doc.cloudnetVersion ?? null,
    createdAt: new Date(doc.createdAt).toISOString(),
    role: access.role,
    permissions: NETWORK_PERMISSIONS.filter((p) => access.permissions.has(p)),
    owner: { userId: ownerId, username: owner?.username ?? ownerId },
  };
}
