import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NetworkModel } from "@/lib/db/models/network";
import { badRequest, OwnsNetworksError } from "@/lib/api/errors";
import { objectIdOf } from "./ids";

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
 * Takes a deleted account out of every network it was a member of. A failure
 * is only logged: the account is gone already, and a member without an
 * account has no access (accountIsOpen).
 */
export async function leaveAllNetworks(userId: string): Promise<void> {
  const uid = accountId(userId);
  try {
    await connectDB();
    await NetworkModel.updateMany({ "members.userId": uid }, { $pull: { members: { userId: uid } } });
  } catch (err) {
    console.warn("[networks] A deleted account could not be taken out of its networks:", err);
  }
}
