import "server-only";

import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import {
  NETWORK_DESCRIPTION_MAX,
  NETWORK_KEY,
  NETWORK_KEY_MAX,
  NETWORK_KEY_MIN,
  NETWORK_NAME_MAX,
  NetworkModel,
  type INetwork,
} from "@/lib/db/models/network";
import { NodeModel } from "@/lib/db/models/node";
import { CLOUDNET_VERSION } from "@/lib/nodes/cloudnet-pins";
import { badRequest, HttpError } from "@/lib/api/errors";
import { canonicalId, objectIdOf } from "./ids";
import { changeWithEntry } from "./network-log";

export { NETWORK_KEY };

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

const NAME_RULE = `A network's name has 1 to ${NETWORK_NAME_MAX} characters`;
const KEY_RULE = `A network's key has ${NETWORK_KEY_MIN} to ${NETWORK_KEY_MAX} lower-case letters and digits, in groups joined by single dashes`;
const DESCRIPTION_RULE = `A network's description is a text of at most ${NETWORK_DESCRIPTION_MAX} characters`;

/** Whether `key` may name a network: the project key's rule, 2 to 32 characters. */
export function isNetworkKey(key: unknown): key is string {
  return (
    typeof key === "string" && key.length >= NETWORK_KEY_MIN && key.length <= NETWORK_KEY_MAX && NETWORK_KEY.test(key)
  );
}

/** A network's name as it is kept: trimmed, 1 to 40 characters; null for anything else. */
export function networkName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= NETWORK_NAME_MAX ? trimmed : null;
}

/** A network's description as it is kept: trimmed, at most 500 characters, "" allowed; null for anything else. */
export function networkDescription(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length <= NETWORK_DESCRIPTION_MAX ? trimmed : null;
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
    async () => {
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
    },
  );
  if (outcome.row) return outcome.row;
  if ((outcome.refused as { code?: number }).code === 11000) {
    throw new HttpError(409, "A network with this key exists", "NETWORK_KEY_TAKEN");
  }
  throw outcome.refused;
}

/**
 * Renames a network or describes it again (its settings). Both are checked
 * before anything is written; an empty change is refused. What changed is
 * logged as NETWORK_UPDATED: the name with `from` and `to`, the description
 * only as `description: true` (its text can be long). A value that stayed
 * the same is not logged, and nothing at all is written when nothing differs.
 * The write is conditional on the values the entry names as before: a change
 * that lost a race to another one is 409 NETWORK_CHANGED, without an entry.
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
  if (!id) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  await connectDB();

  const before = await NetworkModel.findById(id).select("name key description cloudnetVersion").lean<INetwork>();
  if (!before) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  const beforeDescription = before.description ?? "";
  const set: Record<string, string> = {};
  if (name !== null && name !== before.name) set.name = name;
  if (description !== null && description !== beforeDescription) set.description = description;
  if (!Object.keys(set).length) return toRow(before);

  const after = { ...before, ...set } as INetwork;
  const details: Record<string, unknown> = { networkId: id, networkKey: before.key, networkName: after.name };
  if (set.name !== undefined) {
    details.from = before.name;
    details.to = set.name;
  }
  if (set.description !== undefined) details.description = true;
  // A record from before #57 has no description field: "" stands for it.
  const sameDescription = before.description === undefined ? { $in: [null, ""] } : before.description;
  const changed = await changeWithEntry(id, "NETWORK_UPDATED", actorId, details, async () => {
    const res = await NetworkModel.updateOne(
      { _id: id, name: before.name, description: sameDescription },
      { $set: set },
      { runValidators: true },
    );
    return res.modifiedCount === 1;
  });
  if (!changed) throw new HttpError(409, "The network was changed meanwhile: load it again", "NETWORK_CHANGED");
  return toRow(after);
}

/** The ids of the networks a pending or active node belongs to. */
async function takenNetworks(): Promise<mongoose.Types.ObjectId[]> {
  return NodeModel.distinct("network", {
    state: { $in: ["pending", "active"] },
    network: { $type: "objectId" },
  });
}

/** A network as the "Add node" dialog offers it. */
export type NetworkOptionRow = Pick<NetworkRow, "id" | "name" | "key">;

/** A network a CloudNet node waits in for its install, with the node's name. */
export interface WaitingNetworkRow extends NetworkOptionRow {
  nodeName: string;
}

/**
 * The networks of the CloudNet nodes that wait for their install, by node
 * name: the "Add node" dialog keeps such a node in its network when it is
 * added again (a new command for it).
 */
export async function listWaitingNetworks(): Promise<WaitingNetworkRow[]> {
  await connectDB();
  const waiting = await NodeModel.find({ state: "pending", role: "cloudnet", network: { $type: "objectId" } })
    .select("name network")
    .sort({ name: 1 })
    .lean<{ name: string; network: mongoose.Types.ObjectId }[]>();
  if (!waiting.length) return [];
  const docs = await NetworkModel.find({ _id: { $in: waiting.map((n) => n.network) } })
    .select("name key")
    .lean<{ _id: mongoose.Types.ObjectId; name: string; key: string }[]>();
  const byId = new Map(docs.map((n) => [n._id.toString(), n]));
  return waiting.flatMap((node) => {
    const net = byId.get(node.network.toString());
    return net ? [{ id: net._id.toString(), name: net.name, key: net.key, nodeName: node.name }] : [];
  });
}

/** The networks a new CloudNet node may join: those without a pending or active node, by name. */
export async function listFreeNetworks(): Promise<NetworkOptionRow[]> {
  await connectDB();
  const taken = await takenNetworks();
  const docs = await NetworkModel.find({ _id: { $nin: taken } })
    .select("name key")
    .sort({ name: 1, key: 1 })
    .lean<{ _id: mongoose.Types.ObjectId; name: string; key: string }[]>();
  return docs.map((n) => ({ id: n._id.toString(), name: n.name, key: n.key }));
}
