import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel } from "@/lib/db/models/network";
import { NetworkServiceModel, type INetworkService } from "@/lib/db/models/network-service";
import { canonicalId } from "./ids";
import { fitsTask, isServiceName } from "./service-names";
import type { NetworkServiceState, NetworkState, RememberedService } from "./state-types";

/**
 * The static services the panel remembers (#59): see the model. Each read of
 * a network's state (network-state-read.ts) notes those it finds, whether
 * somebody looks or not; looking at them writes nothing.
 *
 * What a CloudNet says is nothing to rely on, so it makes no more than
 * SERVICE_RECORDS_MAX records in a network, and only of names that are ones
 * of their task. Past that a new static service is shown while CloudNet
 * lists it, and is not remembered.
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

/** As many as one read of a network names at most (SERVICES_MAX). */
export const SERVICE_RECORDS_MAX = 1000;

/** What a static service is remembered by. */
type Seen = Pick<NetworkServiceState, "name" | "task" | "static" | "nodeId">;
type RecordDoc = Pick<INetworkService, "_id" | "network" | "name" | "task" | "node" | "firstSeenAt">;

declare global {
  /** The networks that were said to have no room for another record. */
  var aetheraServiceRecordsFull: Set<string> | undefined;
}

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
  const docs = await NetworkServiceModel.find({ network }).sort({ name: 1 }).limit(SERVICE_RECORDS_MAX).lean<RecordDoc[]>();
  return docs.map(toRecord);
}

/** The record of one service of a network; null when it has none. */
export async function serviceRecord(networkId: string, name: string): Promise<NetworkServiceRecord | null> {
  const network = canonicalId(networkId);
  if (!network || !isServiceName(name)) return null;
  await connectDB();
  const doc = await NetworkServiceModel.findOne({ network, name }).lean<RecordDoc>();
  return doc && toRecord(doc);
}

/**
 * Makes the record of each static service that has none yet, and notes the
 * task and the node it is seen with now; nothing is written when there is
 * nothing new. Rotating ones are left out. Answers the network's records.
 */
export async function rememberStaticServices(networkId: string, services: readonly Seen[]): Promise<NetworkServiceRecord[]> {
  const known = await listServiceRecords(networkId);
  const network = canonicalId(networkId);
  if (!network) return known;
  const byName = new Map(known.map((r) => [r.name, r]));
  let room = SERVICE_RECORDS_MAX - known.length;
  let left = 0;
  const changed = services.filter((s) => {
    if (!s.static || !isServiceName(s.name) || !fitsTask(s.task, s.name)) return false;
    const record = byName.get(s.name);
    if (record) return record.task !== s.task || (s.nodeId !== null && record.nodeId !== s.nodeId);
    if (room > 0) return room-- > 0;
    left++;
    return false;
  });
  if (left > 0) tellFull(network, left);
  else if (room > 0) globalThis.aetheraServiceRecordsFull?.delete(network);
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

/** One line in the panel's log when a network has no room for another record, and none again until it had. */
function tellFull(network: string, left: number): void {
  const full = (globalThis.aetheraServiceRecordsFull ??= new Set());
  if (full.has(network)) return;
  full.add(network);
  console.warn(
    `[networks] Network ${network} has ${SERVICE_RECORDS_MAX} static services on record, and its CloudNet names ${left} more: those are not remembered`,
  );
}

/**
 * The remembered services that CloudNet does not list now. One is left out
 * when its game mode is gone or makes rotating services now; its record (and
 * its backups) stay.
 */
export function unlistedOf<T extends RememberedService>(records: readonly T[], state: Pick<NetworkState, "readAt" | "services" | "tasks">): T[] {
  const listed = new Set(state.services.map((s) => s.name));
  const modes = new Set(state.tasks.filter((task) => task.static).map((task) => task.name));
  return records.filter((r) => !listed.has(r.name) && (state.readAt === null || modes.has(r.task)));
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
