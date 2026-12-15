import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel } from "@/lib/db/models/network";
import { NetworkServiceModel, type INetworkService } from "@/lib/db/models/network-service";
import { canonicalId } from "./ids";
import { serviceOf } from "./network-state";
import { isServiceName } from "./service-names";
import type { NetworkServiceState } from "./state-types";

/**
 * The records of a network's static services (#59): see the model. Every
 * one belongs to one network, and is looked up by that network and its name.
 */
export interface NetworkServiceRecord {
  id: string;
  networkId: string;
  name: string;
  task: string;
  /** The panel's id of the node it was last seen on; null when that is not known. */
  nodeId: string | null;
  firstSeenAt: string;
}

/** What a static service is remembered by. */
type Seen = Pick<NetworkServiceState, "name" | "task" | "static" | "nodeId">;
type RecordDoc = Pick<INetworkService, "_id" | "network" | "name" | "task" | "node" | "firstSeenAt">;

function toRecord(doc: RecordDoc): NetworkServiceRecord {
  return {
    id: doc._id.toString(),
    networkId: doc.network.toString(),
    name: doc.name,
    task: doc.task,
    nodeId: doc.node?.toString() ?? null,
    firstSeenAt: new Date(doc.firstSeenAt).toISOString(),
  };
}

/** The records of a network, by name. */
export async function listServiceRecords(networkId: string): Promise<NetworkServiceRecord[]> {
  const network = canonicalId(networkId);
  if (!network) return [];
  await connectDB();
  const docs = await NetworkServiceModel.find({ network }).sort({ name: 1 }).lean<RecordDoc[]>();
  return docs.map(toRecord);
}

/**
 * Makes the record of each static service that has none yet, and notes the
 * task and the node it is seen with now. Rotating ones are left out. Answers
 * the network's records.
 */
export async function rememberStaticServices(networkId: string, services: readonly Seen[]): Promise<NetworkServiceRecord[]> {
  const known = await listServiceRecords(networkId);
  const network = canonicalId(networkId);
  if (!network) return known;
  const byName = new Map(known.map((r) => [r.name, r]));
  const changed = services.filter((s) => {
    if (!s.static || !isServiceName(s.name)) return false;
    const record = byName.get(s.name);
    return !record || record.task !== s.task || (s.nodeId !== null && record.nodeId !== s.nodeId);
  });
  if (changed.length === 0) return known;
  // A read that began before the network was deleted ends here: nothing is kept for one that is gone.
  if (!(await NetworkModel.exists({ _id: network }))) return [];
  await NetworkServiceModel.bulkWrite(
    changed.map((s) => ({
      updateOne: {
        filter: { network: new mongoose.Types.ObjectId(network), name: s.name },
        update: {
          $set: { task: s.task, ...(canonicalId(s.nodeId) ? { node: new mongoose.Types.ObjectId(s.nodeId!) } : {}) },
          $setOnInsert: { firstSeenAt: new Date() },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  ).catch((err: unknown) => {
    // Two that saw it first at once: the unique index let one of them make it.
    if ((err as { code?: unknown }).code !== 11000) throw err;
  });
  return listServiceRecords(networkId);
}

/**
 * The node left its network, and the files of its static services with it:
 * none of them can start on another node. One that another node has too is
 * remembered again when it is seen there.
 */
export async function forgetServicesOfNode(nodeId: string): Promise<void> {
  const node = canonicalId(nodeId);
  if (node) await NetworkServiceModel.deleteMany({ node });
}

/**
 * The record of a static service of this network, made now if this is the
 * first time it is seen. null for a rotating one, and for one that the panel
 * has never seen here. While nobody can say which services there are, and
 * there is no record, it throws why (serviceOf).
 */
export async function networkServiceRecord(networkId: string, name: string): Promise<NetworkServiceRecord | null> {
  const network = canonicalId(networkId);
  if (!network || !isServiceName(name)) return null;
  await connectDB();
  const doc = await NetworkServiceModel.findOne({ network, name }).lean<RecordDoc>();
  if (doc) return toRecord(doc);
  const found = await serviceOf(network, name);
  if (!found?.service.static) return null;
  return (await rememberStaticServices(network, [found.service])).find((r) => r.name === name) ?? null;
}
