import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { InstallTokenModel } from "@/lib/db/models/install-token";
import { NetworkModel, type INetwork, type INetworkMember } from "@/lib/db/models/network";
import { UserModel } from "@/lib/db/models/user";
import { HttpError } from "@/lib/api/errors";
import { canonicalId, objectIdOf } from "./ids";
import { assertStillHolding, whileHolding, type NetworkAccess } from "./network-access";
import { changeWithEntry } from "./network-log";
import { isNetworkMemberRole, type NetworkMemberRole } from "./permissions";

/**
 * A network's members (#57): added, given another role and removed by who
 * holds `network.members` there. The owner is not a member and cannot be
 * made one (Ruling 6). An admin may change other admins, and may remove
 * itself.
 *
 * Each change is made with changeWithEntry: its entry in the network's log is
 * written first, and the change is a conditional write on the member as it
 * was read, so no change is ever without its entry. A change that lost a race
 * to another one is 409 MEMBER_CHANGED, and its entry is taken back.
 *
 * The right of who asks is part of each write as well (whileHolding). The
 * access a route hands in was true when the request came; someone removed or
 * demoted since then is told so (404, 403) and changes nothing.
 *
 * A user id from a request is made canonical once (canonicalId), and ids are
 * compared as ObjectIds: an id in upper-case hex is the same user.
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

function changedMeanwhile(): HttpError {
  return new HttpError(409, "The member was changed meanwhile: load the members again", "MEMBER_CHANGED");
}

/** Who asks, as an id. Anything else has no access. */
function actorOf(actorId: string): mongoose.Types.ObjectId {
  const actor = objectIdOf(actorId);
  if (!actor) throw networkGone();
  return actor;
}

/** Usernames by canonical id; a user that is gone keeps its id as its name. */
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

/** The network's owner and members as they are now; 404 when the network is gone. */
async function readMembers(networkId: string): Promise<Pick<INetwork, "owner" | "members">> {
  const doc = await NetworkModel.findById(networkId).select("owner members").lean<Pick<INetwork, "owner" | "members">>();
  if (!doc) throw networkGone();
  return { owner: doc.owner, members: doc.members ?? [] };
}

/** The member `uid` of the network as read now; 404 NOT_MEMBER when it is none. */
async function memberOf(networkId: string, uid: mongoose.Types.ObjectId): Promise<INetworkMember> {
  const { members } = await readMembers(networkId);
  const member = members.find((m) => uid.equals(m.userId));
  if (!member || !isNetworkMemberRole(member.role)) throw notMember();
  return member;
}

/** The owner, and the members in the order they were added. */
export async function listNetworkMembers(
  networkId: string,
): Promise<{ owner: { userId: string; username: string }; members: NetworkMemberRow[] }> {
  const id = canonicalId(networkId);
  if (!id) throw networkGone();
  await connectDB();
  const doc = await readMembers(id);
  const owner = doc.owner.toString();
  const names = await usernames([owner, ...doc.members.map((m) => m.userId.toString())]);
  return {
    owner: { userId: owner, username: names.get(owner) ?? owner },
    members: doc.members.filter((m) => isNetworkMemberRole(m.role)).map((m) => memberRow(m, names)),
  };
}

const SEARCH_MAX_QUERY = 64;
const SEARCH_MAX_FOUND = 10;

/**
 * The accounts whose name holds `q`, for who adds members: at most 10, by
 * name. `q` is text of any kind: it is cut to 64 characters and read as text,
 * never as a pattern. Disabled accounts are not offered (the project search
 * does not either), nor the owner, the members and the caller.
 */
export async function findUsersToAdd(
  networkId: string,
  actorId: string,
  q: unknown,
): Promise<{ _id: string; username: string }[]> {
  if (typeof q !== "string") return [];
  const text = q.trim().slice(0, SEARCH_MAX_QUERY).trim();
  if (!text) return [];
  const id = canonicalId(networkId);
  if (!id) throw networkGone();
  await connectDB();
  const doc = await readMembers(id);
  const taken = [doc.owner, ...doc.members.map((m) => m.userId)];
  const actor = objectIdOf(actorId);
  if (actor) taken.push(actor);
  const users = await UserModel.find({
    username: { $regex: text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" },
    enabled: true,
    _id: { $nin: taken },
  })
    .select("_id username")
    .sort({ username: 1 })
    .limit(SEARCH_MAX_FOUND)
    .lean<{ _id: mongoose.Types.ObjectId; username: string }[]>();
  return users.map((u) => ({ _id: u._id.toString(), username: u.username }));
}

/**
 * Adds a user to the network with a role. The write adds it only if the user
 * is neither the owner nor a member yet, so two adds at the same time make
 * one member (and one entry), and only while who asks may add members, so
 * nobody who was removed puts themselves back.
 */
export async function addNetworkMember(
  access: NetworkAccess,
  actorId: string,
  userId: unknown,
  role: unknown,
): Promise<NetworkMemberRow> {
  const id = canonicalId(userId);
  if (!id) throw new HttpError(400, "Not a user", "BAD_USER");
  if (!isNetworkMemberRole(role)) throw badRole();
  const actor = actorOf(actorId);
  await connectDB();
  await assertStillHolding(access.id, actorId, "network.members");
  const user = await UserModel.findById(id).select("_id username").lean<{ _id: mongoose.Types.ObjectId; username: string }>();
  if (!user) throw new HttpError(404, "User not found", "USER_NOT_FOUND");
  const uid = user._id;

  const isOwner = () => new HttpError(409, "The owner of a network cannot be made its member", "IS_OWNER");
  const isMember = () => new HttpError(409, "This user is a member already", "ALREADY_MEMBER");
  const now = await readMembers(access.id);
  if (uid.equals(now.owner)) throw isOwner();
  if (now.members.some((m) => uid.equals(m.userId))) throw isMember();

  const member: INetworkMember = { userId: uid, role, addedAt: new Date() };
  const added = await changeWithEntry(
    access.id,
    "NETWORK_MEMBER_ADDED",
    actorId,
    details(access, user.username, id, role),
    async () =>
      (
        await NetworkModel.updateOne(
          {
            _id: access.id,
            owner: { $ne: uid },
            "members.userId": { $ne: uid },
            ...whileHolding(actor, "network.members"),
          },
          { $push: { members: member } },
        )
      ).modifiedCount === 1,
  );
  if (!added) {
    await assertStillHolding(access.id, actorId, "network.members");
    // Another add of this user came first (the owner does not change).
    const after = await readMembers(access.id);
    throw uid.equals(after.owner) ? isOwner() : isMember();
  }
  return memberRow(member, new Map([[id, user.username]]));
}

/** Gives a member another role. The same role changes nothing and writes no entry. */
export async function setNetworkMemberRole(
  access: NetworkAccess,
  actorId: string,
  userId: unknown,
  role: unknown,
): Promise<NetworkMemberRow> {
  if (!isNetworkMemberRole(role)) throw badRole();
  const id = canonicalId(userId);
  if (!id) throw notMember();
  const actor = actorOf(actorId);
  await connectDB();
  await assertStillHolding(access.id, actorId, "network.members");
  const uid = new mongoose.Types.ObjectId(id);
  const was = await memberOf(access.id, uid);
  const names = await usernames([id]);
  if (was.role === role) return memberRow(was, names);

  const changed = await changeWithEntry(
    access.id,
    "NETWORK_MEMBER_ROLE_CHANGED",
    actorId,
    { ...details(access, names.get(id) ?? id, id, role), from: was.role, to: role },
    async () =>
      (
        await NetworkModel.updateOne(
          {
            _id: access.id,
            members: { $elemMatch: { userId: uid, role: was.role } },
            ...whileHolding(actor, "network.members"),
          },
          // The row has a filter of its own: `$` could be the row of who asks, which the query matches too.
          { $set: { "members.$[m].role": role } },
          { arrayFilters: [{ "m.userId": uid, "m.role": was.role }] },
        )
      ).modifiedCount === 1,
  );
  if (!changed) {
    await assertStillHolding(access.id, actorId, "network.members");
    throw changedMeanwhile();
  }
  return memberRow({ ...was, role }, names);
}

/**
 * Ends the install tokens the user made for the network's nodes that are not
 * used yet. Only a warning when it fails: a token is refused anyway once its
 * maker has no access (enrollRunner).
 */
async function endTokensOf(uid: mongoose.Types.ObjectId, networkId: string): Promise<void> {
  const now = new Date();
  try {
    await InstallTokenModel.updateMany(
      { network: networkId, createdBy: uid, usedAt: { $exists: false }, expiresAt: { $gt: now } },
      { $set: { expiresAt: now } },
    );
  } catch (err) {
    console.warn("[networks] The install tokens of a removed member could not be ended:", err);
  }
}

/** Takes a member out of the network, and ends the install tokens they made for it. */
export async function removeNetworkMember(access: NetworkAccess, actorId: string, userId: unknown): Promise<void> {
  const id = canonicalId(userId);
  if (!id) throw notMember();
  const actor = actorOf(actorId);
  await connectDB();
  await assertStillHolding(access.id, actorId, "network.members");
  const uid = new mongoose.Types.ObjectId(id);
  const was = await memberOf(access.id, uid);
  const names = await usernames([id]);

  const removed = await changeWithEntry(
    access.id,
    "NETWORK_MEMBER_REMOVED",
    actorId,
    details(access, names.get(id) ?? id, id, was.role),
    async () =>
      (
        await NetworkModel.updateOne(
          {
            _id: access.id,
            members: { $elemMatch: { userId: uid, role: was.role } },
            ...whileHolding(actor, "network.members"),
          },
          { $pull: { members: { userId: uid } } },
        )
      ).modifiedCount === 1,
  );
  if (!removed) {
    await assertStillHolding(access.id, actorId, "network.members");
    throw changedMeanwhile();
  }
  await endTokensOf(uid, access.id);
}
