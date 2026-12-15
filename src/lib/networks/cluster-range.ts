import "server-only";

import { randomInt } from "node:crypto";
import mongoose from "mongoose";
import {
  CLUSTER_BLOCKS,
  CLUSTER_HOST_MAX,
  clusterAddress,
  freeRanges,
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

/** What a node said its machine uses. */
export interface Using {
  name: string;
  used: readonly string[];
}

/** A range that shares no address with what any of the machines uses, and is none of `refused`; null for none. */
function freeRange(nodes: readonly Using[], refused: ReadonlySet<string>, random: (max: number) => number): string | null {
  const used = [...new Set(nodes.flatMap((node) => node.used))];
  for (const block of CLUSTER_BLOCKS) {
    const free = freeRanges(block, used).filter((range) => !refused.has(range));
    if (free.length > 0) return free[random(free.length)];
  }
  return null;
}

/** The same, or CLUSTER_NO_RANGE with the nodes whose networks are in the way. */
export function pickRange(nodes: readonly Using[], refused: ReadonlySet<string>, random = (max: number) => randomInt(max)): string {
  const range = freeRange(nodes, refused, random);
  if (range !== null) return range;
  const isFree = (some: readonly Using[]) => freeRange(some, refused, () => 0) !== null;
  // Those that leave none by themselves, or else those without which there would be one.
  const alone = nodes.filter((node) => !isFree([node]));
  const needed = nodes.filter((node) => isFree(nodes.filter((other) => other !== node)));
  const names = (alone.length ? alone : needed.length ? needed : nodes).map((node) => node.name);
  throw new ClusterProblem("CLUSTER_NO_RANGE", `The networks of these nodes' machines leave no private address range free: ${names.join(", ")}`, names);
}

/** The network's range, if it has one. */
export async function rangeOf(networkId: string): Promise<string | null> {
  const doc = await NetworkModel.findById(networkId).select("cluster.range").lean<{ cluster?: { range?: string | null } }>();
  return doc?.cluster?.range ?? null;
}

/** Gives the network a range of its own, in place of any it had, whose addresses start anew. */
export async function claimRange(networkId: string, nodes: readonly Using[], refused: ReadonlySet<string>): Promise<string> {
  const taken = new Set(refused);
  for (let i = 0; i < 10; i++) {
    const range = pickRange(nodes, taken);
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
