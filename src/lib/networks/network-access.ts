import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { HttpError } from "@/lib/api/errors";
import { isNetworkKey } from "./network.service";
import {
  isNetworkMemberRole,
  networkPermissionsOf,
  type NetworkPermission,
  type NetworkRole,
} from "./permissions";

/**
 * A user's access to a network (#57): the user's role there and what it
 * allows. It comes from the network's owner and members only, never from the
 * user's global roles or permissions, so a global admin (even `*`) who is not
 * a member has none (Ruling 4).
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

/** An id as the panel makes them: 24 hex digits (ObjectId.isValid also takes any 12 characters). */
export function isObjectIdText(v: unknown): v is string {
  return typeof v === "string" && /^[0-9a-f]{24}$/i.test(v);
}

type AccessDoc = Pick<INetwork, "_id" | "key" | "name" | "owner"> & Partial<Pick<INetwork, "members" | "description">>;

/** The user's role in the network: owner, a member's known role, or none. */
function roleIn(doc: AccessDoc, userId: string): NetworkRole | null {
  if (doc.owner.toString() === userId) return "owner";
  const member = (doc.members ?? []).find((m) => m.userId.toString() === userId);
  return member && isNetworkMemberRole(member.role) ? member.role : null;
}

/** The networks a user owns or is a member of. */
function openTo(uid: mongoose.Types.ObjectId) {
  return { $or: [{ owner: uid }, { "members.userId": uid }] };
}

/**
 * The user's access to the network with this key; null for a key that is
 * not one, an id that is not a user's, a network that is not there, and a
 * user who is neither its owner nor a member. It never reads the user's
 * roles or permissions.
 */
export async function resolveNetworkAccess(key: string, userId: string): Promise<NetworkAccess | null> {
  if (!isNetworkKey(key) || !isObjectIdText(userId)) return null;
  await connectDB();
  const uid = new mongoose.Types.ObjectId(userId);
  const doc = await NetworkModel.findOne({ key, ...openTo(uid) })
    .select("_id key name owner members")
    .lean<AccessDoc>();
  if (!doc) return null;
  const role = roleIn(doc, userId);
  if (!role) return null;
  return { id: doc._id.toString(), key: doc.key, name: doc.name, role, permissions: networkPermissionsOf(role) };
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
  const access = await resolveNetworkAccess(key, userId);
  if (!access) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  if (!access.permissions.has(permission)) throw new HttpError(403, "Insufficient permissions", "NETWORK_FORBIDDEN");
  return access;
}

/** The networks a user owns or is a member of, with the user's role, by name. */
export async function networksOpenTo(userId: string): Promise<NetworkListRow[]> {
  if (!isObjectIdText(userId)) return [];
  await connectDB();
  const docs = await NetworkModel.find(openTo(new mongoose.Types.ObjectId(userId)))
    .select("_id key name description owner members")
    .sort({ name: 1, key: 1 })
    .lean<AccessDoc[]>();
  return docs.flatMap((doc) => {
    const role = roleIn(doc, userId);
    return role
      ? [{ id: doc._id.toString(), key: doc.key, name: doc.name, description: doc.description ?? "", role }]
      : [];
  });
}

/** Whether a user owns or is a member of any network (the nav entry). */
export async function hasAnyNetwork(userId: string): Promise<boolean> {
  if (!isObjectIdText(userId)) return false;
  await connectDB();
  return !!(await NetworkModel.exists(openTo(new mongoose.Types.ObjectId(userId))));
}
