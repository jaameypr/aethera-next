import "server-only";

import { randomInt } from "node:crypto";
import mongoose from "mongoose";
import {
  CLUSTER_HOST_MAX,
  CLUSTER_RANGES,
  clusterAddress,
  clusterRangeAt,
  rangeTaken,
  rangeTouches,
} from "@/host/protocol/cluster";
import { NetworkModel } from "@/lib/db/models/network";
import { ClusterProblem } from "./cluster-nodes";

/**
 * The private range of a network and the addresses in it (#63). A range is
 * one network's alone in this panel (a unique index holds that, also when
 * two networks choose at once), and an address is given once: the count of
 * them only grows, so a node that comes later never has the address a peer
 * entry somewhere still has for one that is gone.
 */

const idOf = (id: string) => new mongoose.Types.ObjectId(id);

/** How many ranges are looked at before the panel says there is none. */
const TRIES = 200;

/**
 * A range none of the machines use (`used`) and none of `refused` is.
 * Preferred is one that no net of theirs touches at all; the second half of
 * the tries takes one inside a net too large to avoid (rangeTaken).
 */
export function pickRange(used: readonly string[], refused: ReadonlySet<string>, random = (max: number) => randomInt(max)): string {
  for (let i = 0; i < TRIES; i++) {
    const range = clusterRangeAt(random(CLUSTER_RANGES));
    const no = i < TRIES / 2 ? rangeTouches(range, used) : rangeTaken(range, used);
    if (!no && !refused.has(range)) return range;
  }
  throw new ClusterProblem("CLUSTER_NO_RANGE", "No private address range is free on all of the network's machines");
}

/** The network's range, if it has one. */
export async function rangeOf(networkId: string): Promise<string | null> {
  const doc = await NetworkModel.findById(networkId).select("cluster.range").lean<{ cluster?: { range?: string | null } }>();
  return doc?.cluster?.range ?? null;
}

/** Gives the network a range of its own, in place of any it had, whose addresses start anew. */
export async function claimRange(networkId: string, used: readonly string[], refused: ReadonlySet<string>): Promise<string> {
  const taken = new Set(refused);
  for (let i = 0; i < 10; i++) {
    const range = pickRange(used, taken);
    try {
      await NetworkModel.updateOne({ _id: idOf(networkId) }, { $set: { "cluster.range": range, "cluster.nextHost": 1 } });
      return range;
    } catch (err) {
      // Another network has it.
      if ((err as { code?: number }).code !== 11000) throw err;
      taken.add(range);
    }
  }
  throw new ClusterProblem("CLUSTER_NO_RANGE", "No private address range is free in this panel");
}

/** The next address of the network's range, never given before. */
export async function claimAddress(networkId: string, range: string): Promise<string> {
  const before = await NetworkModel.findOneAndUpdate(
    { _id: idOf(networkId), "cluster.range": range, "cluster.nextHost": { $lte: CLUSTER_HOST_MAX } },
    { $inc: { "cluster.nextHost": 1 } },
  )
    .select("cluster.nextHost")
    .lean<{ cluster?: { nextHost?: number } }>();
  const host = before?.cluster?.nextHost;
  if (host === undefined) throw new ClusterProblem("CLUSTER_NO_RANGE", "Every address of the network's private range was used");
  return clusterAddress(range, host);
}
