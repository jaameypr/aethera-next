import "server-only";

import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type ClusterJob, type ClusterJobKind, type OrphanTask } from "@/lib/db/models/network";
import { NodeModel } from "@/lib/db/models/node";
import type { ProjectLogAction } from "@/lib/db/models/project-log";
import { HttpError, publicErrorMessage } from "@/lib/api/errors";
import { checkPermission } from "@/lib/services/permission-check";
import { assertStillHolding, resolveNetworkAccessById, whileHolding } from "./network-access";
import { changeWithEntry, logNetworkAction } from "./network-log";
import { ClusterProblem } from "./cluster-nodes";

/**
 * The one change of a network's cluster under way (#63). It takes minutes
 * (CloudNet restarts, services are waited for), so it runs on after its
 * request was answered, and the network's record says how far it is: the
 * page asks for that.
 *
 * A network has one at a time, taken by a single conditional write, as two
 * would write each other's peers away. Networks do not wait for each other.
 * Who started it has to hold the right to the end: it is looked at again as
 * each step begins, as a removal can wait for hours before it stops anything.
 * A panel that is restarted leaves its changes where they are: they end as
 * CLUSTER_INTERRUPTED, and each can be started again.
 */

/** How often a job says it is alive, and after how long without that it counts as one a restart ended. */
const BEAT_MS = 20_000;
export const JOB_STALE_MS = 2 * 60_000;

/** The log of each kind: its entry when it was asked for, and one with what came of it. */
const LOGGED: Record<ClusterJobKind, ProjectLogAction> = {
  connect: "NETWORK_NODE_CONNECTED",
  apply: "NETWORK_CLUSTER_APPLIED",
  remove: "NETWORK_NODE_REMOVED",
  standalone: "NETWORK_NODE_STANDALONE",
};

/** The panel lost the job: another took its place. It writes nothing any more. */
class JobLost extends Error {}

export interface JobHandle {
  /**
   * Says which step begins; throws when the job is not this one's any more,
   * or who started it may not change the network's nodes any more.
   */
  step(name: string): Promise<void>;
  /** What a person said meanwhile. */
  asked(): Promise<ClusterJob["asked"]>;
  /** Names nodes that could not be told of the change: shown with a job that is done. */
  note(nodes: string[]): void;
  /** Names tasks that can start nowhere any more: shown with a job that is done. */
  orphaned(tasks: OrphanTask[]): void;
  /** Adds to what the log says of it when it ends. */
  log(details: Record<string, unknown>): void;
  /** Ends it as not done, without an error: a person took it back, which is in the log already (sayToJob). */
  cancelled(): void;
}

const idOf = (id: string) => new mongoose.Types.ObjectId(id);

/** Matches a network none of whose changes is under way: there is none, it ended, or its panel is gone. */
export const noJobRuns = (now = Date.now()) => ({
  $or: [
    { "cluster.job": null },
    { "cluster.job.state": { $ne: "running" } },
    { "cluster.job.beat": { $lt: new Date(now - JOB_STALE_MS) } },
  ],
});

/** The job of a network as its record has it; a running one of a panel that is gone is told as failed. */
export function settled(job: ClusterJob | null | undefined): ClusterJob | null {
  if (!job) return null;
  if (job.state !== "running" || Date.now() - new Date(job.beat).getTime() < JOB_STALE_MS) return job;
  return { ...job, state: "failed", error: "CLUSTER_INTERRUPTED", errorNodes: [] };
}

/** Holds what the routes that start a change ask for: the network, with an open account, and nodes.manage. */
async function mayChange(networkId: string, actorId: string): Promise<boolean> {
  const access = await resolveNetworkAccessById(networkId, actorId);
  return !!access?.permissions.has("network.view") && (await checkPermission(actorId, "nodes.manage"));
}

/**
 * Takes the network for a job and runs `work` in the background; answers
 * once it is taken and logged. CLUSTER_BUSY while another runs, and
 * CLOUDNET_UPDATE_RUNNING while its CloudNet is updated: each node's is
 * stopped and swapped then. When the
 * entry in the log cannot be written, nothing is done.
 */
export async function startJob(
  networkId: string,
  actorId: string,
  about: { kind: ClusterJobKind; nodeId: string | null; nodeName: string },
  work: (job: JobHandle) => Promise<void>,
): Promise<void> {
  await connectDB();
  if (!(await checkPermission(actorId, "nodes.manage"))) throw new HttpError(403, "Insufficient permissions", "FORBIDDEN");
  const now = new Date();
  const job: ClusterJob = {
    id: randomUUID(),
    kind: about.kind,
    nodeId: about.nodeId === null ? null : idOf(about.nodeId),
    nodeName: about.nodeName,
    step: "start",
    state: "running",
    by: idOf(actorId),
    startedAt: now,
    beat: now,
    asked: null,
    error: null,
    errorNodes: [],
  };
  const network = await NetworkModel.findOneAndUpdate(
    { _id: idOf(networkId), "cloudnetUpdate.state": { $ne: "running" }, $and: [noJobRuns(now.getTime()), whileHolding(idOf(actorId), "network.view")] },
    { $set: { "cluster.job": job } },
  )
    .select("name key")
    .lean<{ name: string; key: string }>();
  if (!network) await assertStillHolding(networkId, actorId, "network.view");
  if (!network && (await NetworkModel.exists({ _id: idOf(networkId), "cloudnetUpdate.state": "running" }))) {
    throw new HttpError(409, "This network's CloudNet is being updated: wait until that is done", "CLOUDNET_UPDATE_RUNNING");
  }
  if (!network) throw new ClusterProblem("CLUSTER_BUSY", "The network's nodes are being changed already: wait until that is done");

  const mine = { _id: idOf(networkId), "cluster.job.id": job.id };
  const set = async (fields: Partial<ClusterJob>) => {
    const $set = Object.fromEntries(Object.entries({ ...fields, beat: new Date() }).map(([name, value]) => [`cluster.job.${name}`, value]));
    const { matchedCount } = await NetworkModel.updateOne(mine, { $set });
    if (matchedCount === 0) throw new JobLost("Another change took this one's place");
  };
  const details: Record<string, unknown> = {
    networkId,
    networkKey: network.key,
    networkName: network.name,
    ...(about.nodeId === null ? {} : { nodeId: about.nodeId, nodeName: about.nodeName }),
  };
  const action = LOGGED[about.kind];
  try {
    await logNetworkAction(networkId, action, actorId, { ...details, result: "requested" });
  } catch (err) {
    await NetworkModel.updateOne(mine, { $set: { "cluster.job": null } }).catch(() => {});
    throw err;
  }

  let unreached: string[] = [];
  let orphans: OrphanTask[] = [];
  let cancelled = false;
  const handle: JobHandle = {
    async step(name) {
      await set({ step: name });
      if (await mayChange(networkId, actorId)) return;
      throw new ClusterProblem("CLUSTER_RIGHT_LOST", "Who started this may not change the network's nodes any more");
    },
    async asked() {
      const doc = await NetworkModel.findOne(mine).select("cluster.job.asked").lean<{ cluster?: { job?: Pick<ClusterJob, "asked"> } }>();
      if (!doc) throw new JobLost("Another change took this one's place");
      return doc.cluster?.job?.asked ?? null;
    },
    note(nodes) {
      unreached = nodes;
    },
    orphaned(tasks) {
      orphans = tasks;
      if (tasks.length) details.orphans = tasks.map(({ task }) => task).join(", ");
    },
    log(more) {
      Object.assign(details, more);
    },
    cancelled() {
      cancelled = true;
    },
  };
  const beat = setInterval(() => void set({}).catch(() => {}), BEAT_MS);
  beat.unref?.();

  const end = async (fields: Partial<ClusterJob>, outcome: Record<string, unknown>) => {
    clearInterval(beat);
    await logNetworkAction(networkId, action, actorId, { ...details, ...outcome }).catch((err: unknown) =>
      console.error(`[networks] What came of ${action} was not written to the log:`, err),
    );
    await set(fields);
  };
  const running = (async () => {
    try {
      await work(handle);
      if (cancelled) {
        clearInterval(beat);
        await set({ state: "done", step: "cancelled" });
      } else await end({ state: "done", errorNodes: unreached, orphans }, unreached.length ? { unreached } : {});
    } catch (err) {
      clearInterval(beat);
      if (err instanceof JobLost) return;
      const known = err instanceof ClusterProblem;
      if (!known) console.error(`[networks] A change of a cluster (${about.kind}) failed:`, err);
      const error = known && err.code ? err.code : "CLUSTER_NODE_FAILED";
      const errorNodes = known ? err.nodes : [];
      await end({ state: "failed", error, errorNodes }, { result: "failed", error, nodes: errorNodes, reason: publicErrorMessage(err).slice(0, 500) }).catch(
        (failure: unknown) => {
          if (!(failure instanceof JobLost)) console.error("[networks] A failed change of a cluster was not written down:", failure);
        },
      );
    } finally {
      clearInterval(beat);
      underWay().delete(networkId);
    }
  })();
  underWay().set(networkId, running);
}

declare global {
  var aetheraClusterJobs: Map<string, Promise<void>> | undefined;
}

function underWay(): Map<string, Promise<void>> {
  return (globalThis.aetheraClusterJobs ??= new Map());
}

/** For tests: resolves once the network's change is over. */
export async function jobDone(networkId: string): Promise<void> {
  await underWay().get(networkId);
}

/**
 * Says something to a removal that waits for services; false when none of
 * that node does. Whoever says it need not be who started the removal, so it
 * has its own entry in the log.
 */
export async function sayToJob(networkId: string, nodeId: string, asked: "now" | "cancel", actorId: string): Promise<boolean> {
  await connectDB();
  const waits = {
    _id: idOf(networkId),
    "cluster.job.state": "running",
    "cluster.job.kind": "remove",
    "cluster.job.step": "drain",
    "cluster.job.nodeId": idOf(nodeId),
  };
  const network = await NetworkModel.findOne(waits)
    .select("name key cluster.job.nodeName")
    .lean<{ name: string; key: string; cluster: { job: Pick<ClusterJob, "nodeName"> } }>();
  if (!network) return false;
  const details = {
    networkId,
    networkKey: network.key,
    networkName: network.name,
    nodeId,
    nodeName: network.cluster.job.nodeName,
    result: asked === "now" ? "now" : "cancelled",
  };
  return changeWithEntry(networkId, LOGGED.remove, actorId, details, async () => {
    const { matchedCount } = await NetworkModel.updateOne(waits, { $set: { "cluster.job.asked": asked } });
    return matchedCount > 0;
  });
}

/** Puts what came of a change away, for everyone. One that still runs, or that another took the place of, is left alone. */
export async function dismissJob(networkId: string, jobId: string): Promise<void> {
  await connectDB();
  await NetworkModel.updateOne({ _id: idOf(networkId), "cluster.job.id": jobId, ...noJobRuns() }, { $set: { "cluster.job.dismissed": true } });
}

/**
 * At the panel's start: the changes the last process left under way have
 * ended, and the rule of one live node per network, which a database from
 * before clusters still has as an index, goes.
 */
export async function startClusters(): Promise<void> {
  await connectDB();
  await NetworkModel.updateMany(
    { "cluster.job.state": "running" },
    { $set: { "cluster.job.state": "failed", "cluster.job.error": "CLUSTER_INTERRUPTED", "cluster.job.errorNodes": [] } },
  );
  const indexes = (await NodeModel.collection.indexes().catch(() => [])) as { name?: string; unique?: boolean; key?: object }[];
  const old = indexes.find((one) => one.unique === true && JSON.stringify(one.key) === '{"network":1}');
  if (old?.name) await NodeModel.collection.dropIndex(old.name);
}
