import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork, type INetworkMember } from "@/lib/db/models/network";
import { UserModel } from "@/lib/db/models/user";
import { HttpError } from "@/lib/api/errors";
import { isObjectIdText, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { isNetworkMemberRole, type NetworkMemberRole } from "./permissions";

/**
 * A network's members (#57): added, given another role and removed by who
 * holds `network.members` there (the routes check it), each change with one
 * entry in the network's log. The owner is not a member and cannot be made
 * one (Ruling 6). An admin may change other admins, and may remove itself.
 */

export interface NetworkMemberRow {
  userId: string;
  username: string;
  role: NetworkMemberRole;
  addedAt: string;
}

const ROLE_RULE = "A member's role is admin, manager or viewer";

function badRole(): HttpError {
  return new HttpError(400, ROLE_RULE, "BAD_ROLE");
}

function notMember(): HttpError {
  return new HttpError(404, "Not a member of this network", "NOT_MEMBER");
}

function networkGone(): HttpError {
  return new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
}

/** Usernames by id; a user that is gone keeps its id as its name. */
async function usernames(ids: string[]): Promise<Map<string, string>> {
  const users = ids.length
    ? await UserModel.find({ _id: { $in: ids } })
        .select("_id username")
        .lean<{ _id: mongoose.Types.ObjectId; username: string }[]>()
    : [];
  return new Map(users.map((u) => [u._id.toString(), u.username]));
}

function memberRow(m: INetworkMember, names: Map<string, string>): NetworkMemberRow {
  const userId = m.userId.toString();
  return {
    userId,
    username: names.get(userId) ?? userId,
    role: m.role,
    addedAt: new Date(m.addedAt ?? 0).toISOString(),
  };
}

/** What every member entry in the log says about the network and the member. */
function details(access: NetworkAccess, member: string, memberId: string, role: NetworkMemberRole) {
  return { networkId: access.id, networkKey: access.key, networkName: access.name, member, memberId, role };
}

/** The owner, and the members in the order they were added. */
export async function listNetworkMembers(
  networkId: string,
): Promise<{ owner: { userId: string; username: string }; members: NetworkMemberRow[] }> {
  if (!isObjectIdText(networkId)) throw networkGone();
  await connectDB();
  const doc = await NetworkModel.findById(networkId).select("owner members").lean<Pick<INetwork, "owner" | "members">>();
  if (!doc) throw networkGone();
  const members = doc.members ?? [];
  const owner = doc.owner.toString();
  const names = await usernames([owner, ...members.map((m) => m.userId.toString())]);
  return {
    owner: { userId: owner, username: names.get(owner) ?? owner },
    members: members.filter((m) => isNetworkMemberRole(m.role)).map((m) => memberRow(m, names)),
  };
}

/**
 * Adds a user to the network with a role. One conditional update adds it
 * only if the user is neither the owner nor a member yet, so two adds at the
 * same time make one member.
 */
export async function addNetworkMember(
  access: NetworkAccess,
  actorId: string,
  userId: unknown,
  role: unknown,
): Promise<NetworkMemberRow> {
  if (!isObjectIdText(userId)) throw new HttpError(400, "Not a user", "BAD_USER");
  if (!isNetworkMemberRole(role)) throw badRole();
  await connectDB();
  const user = await UserModel.findById(userId).select("_id username").lean<{ _id: mongoose.Types.ObjectId; username: string }>();
  if (!user) throw new HttpError(404, "User not found", "USER_NOT_FOUND");

  const uid = new mongoose.Types.ObjectId(userId);
  const member: INetworkMember = { userId: uid, role, addedAt: new Date() };
  const added = await NetworkModel.findOneAndUpdate(
    { _id: access.id, owner: { $ne: uid }, "members.userId": { $ne: uid } },
    { $push: { members: member } },
    { new: true },
  )
    .select("_id")
    .lean();
  if (!added) {
    const doc = await NetworkModel.findById(access.id).select("owner").lean<Pick<INetwork, "owner">>();
    if (!doc) throw networkGone();
    if (doc.owner.toString() === userId) {
      throw new HttpError(409, "The owner of a network cannot be made its member", "IS_OWNER");
    }
    throw new HttpError(409, "This user is a member already", "ALREADY_MEMBER");
  }
  await logNetworkAction(access.id, "NETWORK_MEMBER_ADDED", actorId, details(access, user.username, userId, role));
  return memberRow(member, new Map([[userId, user.username]]));
}

/** Gives a member another role. The same role changes nothing and writes no entry. */
export async function setNetworkMemberRole(
  access: NetworkAccess,
  actorId: string,
  userId: string,
  role: unknown,
): Promise<NetworkMemberRow> {
  if (!isNetworkMemberRole(role)) throw badRole();
  if (!isObjectIdText(userId)) throw notMember();
  await connectDB();
  const uid = new mongoose.Types.ObjectId(userId);
  // The member as it was, read in the same step that changes it; only when its role differs.
  const before = await NetworkModel.findOneAndUpdate(
    { _id: access.id, members: { $elemMatch: { userId: uid, role: { $ne: role } } } },
    { $set: { "members.$.role": role } },
    { new: false },
  )
    .select("members")
    .lean<Pick<INetwork, "members">>();
  const names = await usernames([userId]);
  if (!before) {
    const doc = await NetworkModel.findOne({ _id: access.id, "members.userId": uid })
      .select("members")
      .lean<Pick<INetwork, "members">>();
    const same = doc?.members.find((m) => m.userId.toString() === userId);
    if (!same) throw notMember();
    return memberRow(same, names);
  }
  const was = before.members.find((m) => m.userId.toString() === userId)!;
  const username = names.get(userId) ?? userId;
  await logNetworkAction(access.id, "NETWORK_MEMBER_ROLE_CHANGED", actorId, {
    ...details(access, username, userId, role),
    from: was.role,
    to: role,
  });
  return memberRow({ ...was, role }, names);
}

/** Takes a member out of the network. */
export async function removeNetworkMember(access: NetworkAccess, actorId: string, userId: string): Promise<void> {
  if (!isObjectIdText(userId)) throw notMember();
  await connectDB();
  const uid = new mongoose.Types.ObjectId(userId);
  const before = await NetworkModel.findOneAndUpdate(
    { _id: access.id, "members.userId": uid },
    { $pull: { members: { userId: uid } } },
    { new: false },
  )
    .select("members")
    .lean<Pick<INetwork, "members">>();
  if (!before) throw notMember();
  const was = before.members.find((m) => m.userId.toString() === userId)!;
  const names = await usernames([userId]);
  await logNetworkAction(
    access.id,
    "NETWORK_MEMBER_REMOVED",
    actorId,
    details(access, names.get(userId) ?? userId, userId, was.role),
  );
}
