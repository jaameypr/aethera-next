import "server-only";

import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NETWORK_KEY, NetworkModel, type INetwork } from "@/lib/db/models/network";
import { CLOUDNET_VERSION } from "@/lib/nodes/cloudnet-pins";
import { badRequest, HttpError, unauthorized } from "@/lib/api/errors";
import { changingAccounts } from "@/lib/services/access-turns";
import { accountIsOpen } from "./account";
import { canonicalId, objectIdOf } from "./ids";
import { DESCRIPTION_RULE, KEY_RULE, NAME_RULE, isNetworkKey, networkDescription, networkName } from "./names";
import { assertStillHolding, whileHolding } from "./network-access";
import { changeWithEntry } from "./network-log";

export { NETWORK_KEY, isNetworkKey, networkDescription, networkName };

/**
 * CloudNet networks (#56, #57): made with a name, a key and maybe a
 * description by a user who becomes their owner; renamed and described
 * again from their settings. Every change is logged under the network
 * (`_network:<id>`), with changeWithEntry: the entry first, so that no
 * change is ever without its entry.
 */

export interface NetworkRow {
  id: string;
  name: string;
  key: string;
  description: string;
  /** The CloudNet version pinned when it was made; null on a record from before #57. */
  cloudnetVersion: string | null;
}

function toRow(doc: Pick<INetwork, "_id" | "name" | "key"> & Partial<Pick<INetwork, "description" | "cloudnetVersion">>): NetworkRow {
  return {
    id: doc._id.toString(),
    name: doc.name,
    key: doc.key,
    description: doc.description ?? "",
    cloudnetVersion: doc.cloudnetVersion ?? null,
  };
}

/** Whether a failed write certainly wrote nothing: a taken key, or a record the schema refused. */
function wroteNothing(err: unknown): boolean {
  return (err as { code?: number }).code === 11000 || (err as { name?: string }).name === "ValidationError";
}

/**
 * Makes a network owned by `ownerId`, with a new cluster id and the CloudNet
 * version of this panel. Its NETWORK_CREATED entry is written first, under
 * the id the network then gets; when the network is not made (a key that is
 * taken: 409 NETWORK_KEY_TAKEN), the entry is taken back.
 */
export async function createNetwork(
  name: string,
  key: string,
  ownerId: string,
  description: unknown = "",
): Promise<NetworkRow> {
  const kept = networkName(name);
  if (!kept) throw new HttpError(400, NAME_RULE, "BAD_NAME");
  if (!isNetworkKey(key)) throw new HttpError(400, KEY_RULE, "BAD_KEY");
  const about = networkDescription(description);
  if (about === null) throw new HttpError(400, DESCRIPTION_RULE, "BAD_DESCRIPTION");
  const owner = objectIdOf(ownerId);
  if (!owner) throw badRequest("Not a user");
  await connectDB();

  const _id = new mongoose.Types.ObjectId();
  const id = _id.toString();
  const outcome: { row?: NetworkRow; refused?: unknown } = {};
  await changeWithEntry(
    id,
    "NETWORK_CREATED",
    owner.toString(),
    { networkId: id, networkName: kept, networkKey: key },
    // In the accounts' turn, as an account's deletion is: that asks whether the
    // account owns a network, and one made between its look and its write would
    // be nobody's.
    () => changingAccounts(async () => {
      if (!(await accountIsOpen(owner.toString()))) {
        outcome.refused = unauthorized();
        return false;
      }
      try {
        const made = await NetworkModel.create({
          _id,
          name: kept,
          key,
          description: about,
          owner,
          members: [],
          clusterId: randomUUID(),
          cloudnetVersion: CLOUDNET_VERSION,
        });
        outcome.row = toRow(made);
        return true;
      } catch (err) {
        if (!wroteNothing(err)) throw err;
        outcome.refused = err;
        return false;
      }
    }),
  );
  if (outcome.row) return outcome.row;
  if ((outcome.refused as { code?: number }).code === 11000) {
    throw new HttpError(409, "A network with this key exists", "NETWORK_KEY_TAKEN");
  }
  throw outcome.refused;
}

/**
 * Renames a network or describes it again (its settings), for who holds
 * `network.settings` there. Both values are checked before anything is
 * written; an empty change is refused. What changed is logged as
 * NETWORK_UPDATED: the name with `from` and `to`, the description only as
 * `description: true` (its text can be long). A value that stayed the same
 * is not logged, and nothing at all is written when nothing differs.
 *
 * The write asks again for the user's right, and for the values it changes
 * as they were read: a change that lost a race to another one of the same
 * value is 409 NETWORK_CHANGED, without an entry. Two changes of different
 * values both stay.
 */
export async function updateNetwork(
  networkId: string,
  actorId: string,
  patch: { name?: unknown; description?: unknown },
): Promise<NetworkRow> {
  const hasName = patch.name !== undefined;
  const hasDescription = patch.description !== undefined;
  if (!hasName && !hasDescription) throw new HttpError(400, "Nothing to change", "NOTHING_TO_CHANGE");
  const name = hasName ? networkName(patch.name) : null;
  if (hasName && name === null) throw new HttpError(400, NAME_RULE, "BAD_NAME");
  const description = hasDescription ? networkDescription(patch.description) : null;
  if (hasDescription && description === null) throw new HttpError(400, DESCRIPTION_RULE, "BAD_DESCRIPTION");
  const id = canonicalId(networkId);
  const actor = objectIdOf(actorId);
  if (!id || !actor) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  await connectDB();

  await assertStillHolding(id, actorId, "network.settings");
  const read = () => NetworkModel.findById(id).select("name key description cloudnetVersion").lean<INetwork>();
  const before = await read();
  if (!before) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  const set: Record<string, string> = {};
  const asRead: Record<string, unknown> = {};
  const details: Record<string, unknown> = { networkId: id, networkKey: before.key, networkName: before.name };
  if (name !== null && name !== before.name) {
    set.name = name;
    asRead.name = before.name;
    details.networkName = name;
    details.from = before.name;
    details.to = name;
  }
  if (description !== null && description !== (before.description ?? "")) {
    set.description = description;
    // A record from before #57 has no description field: "" stands for it.
    asRead.description = before.description === undefined ? { $in: [null, ""] } : before.description;
    details.description = true;
  }
  if (!Object.keys(set).length) return toRow(before);

  const changed = await changeWithEntry(id, "NETWORK_UPDATED", actorId, details, async () => {
    const res = await NetworkModel.updateOne(
      { _id: id, ...asRead, ...whileHolding(actor, "network.settings") },
      { $set: set },
      { runValidators: true },
    );
    return res.modifiedCount === 1;
  });
  if (!changed) {
    await assertStillHolding(id, actorId, "network.settings");
    throw new HttpError(409, "The network was changed meanwhile: load it again", "NETWORK_CHANGED");
  }
  // The other value may have been changed by someone else meanwhile.
  return toRow((await read()) ?? ({ ...before, ...set } as INetwork));
}
