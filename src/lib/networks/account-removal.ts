import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { badRequest, OwnsNetworksError } from "@/lib/api/errors";
import { objectIdOf } from "./ids";
import { logNetworkAction } from "./network-log";

/** The account's id; 400 for anything that is none, so that it is never taken for an account without networks. */
function accountId(userId: string) {
  const uid = objectIdOf(userId);
  if (!uid) throw badRequest("Not a user id");
  return uid;
}

/**
 * Networks and the deletion of an account (#57). An owner's account cannot
 * be deleted (409 OWNS_NETWORKS, with the networks' names): nobody could
 * take the network over, its key would stay taken and its node run on. The
 * account can be disabled instead.
 */
export async function assertOwnsNoNetwork(userId: string): Promise<void> {
  const uid = accountId(userId);
  await connectDB();
  const owned = await NetworkModel.find({ owner: uid })
    .select("name")
    .collation({ locale: "en", strength: 2 })
    .sort({ name: 1, key: 1 })
    .lean<{ name: string }[]>();
  if (owned.length) throw new OwnsNetworksError(owned.map((n) => n.name));
}

/**
 * Takes a deleted account out of every network it was a member of, with an
 * entry in each network's log of who deleted it. A failure is only logged:
 * the account is gone already, and a member without an account has no access
 * (accountIsOpen).
 */
export async function leaveAllNetworks(userId: string, username: string, actorId: string): Promise<void> {
  const uid = accountId(userId);
  try {
    await connectDB();
    const left = await NetworkModel.find({ "members.userId": uid })
      .select("key name members")
      .lean<(Pick<INetwork, "key" | "name" | "members"> & { _id: object })[]>();
    await NetworkModel.updateMany({ "members.userId": uid }, { $pull: { members: { userId: uid } } });
    for (const network of left) {
      await logNetworkAction(network._id.toString(), "NETWORK_MEMBER_REMOVED", actorId, {
        networkId: network._id.toString(),
        networkKey: network.key,
        networkName: network.name,
        member: username,
        memberId: uid.toString(),
        role: network.members.find((m) => uid.equals(m.userId))?.role,
        accountDeleted: true,
      });
    }
  } catch (err) {
    console.warn("[networks] A deleted account could not be taken out of its networks, or that could not be logged:", err);
  }
}
