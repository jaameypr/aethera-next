import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NodeModel, type INode, type NodeUpdate } from "@/lib/db/models/node";
import { ProjectLogModel } from "@/lib/db/models/project-log";
import { AsyncJobModel } from "@/lib/db/models/async-job";
import { ServerModel } from "@/lib/db/models/server";
import { MOVES_IN_FLIGHT, ServerMoveModel } from "@/lib/db/models/server-move";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { HttpError, notFound } from "@/lib/api/errors";
import { orderTimeoutMs, PROTOCOL_UNNAMED, type RunnerVersion } from "@/host/protocol/messages";
import { OrderError, sendOrder } from "./outbox";
import { isConnected, onRunnerVersion } from "./presence";
import { imageDigest, panelFacts, runnerSupport, type RunnerSupport } from "./runner-support";
import { roleFilter } from "./roles";
import { runnerImage } from "./setup";

/**
 * Updating a node's runner (design 6.13). Panel and runner carry the same
 * version; the panel is updated first, then each runner, by the order
 * `node.update` with the panel's runner image, pinned by digest. The runner
 * replaces its own container (host/runner/self-update.ts) and the servers'
 * containers keep running. The update is on the node's record from the order
 * until the runner is back with that image (logged as NODE_UPDATED), or
 * until it failed: the runner said why, the order failed, or it did not come
 * back in UPDATE_TIMEOUT_MS. A runner updated by hand on the node (the
 * install command with --update) is logged once the panel sees its new image.
 */

/** How long a runner has to come back with the new image. */
export const UPDATE_TIMEOUT_MS = 10 * 60_000;
/** The first protocol whose runners take `node.update`; older ones are updated by hand. */
const UPDATES_ITSELF_FROM = 2;

type Recorded = Pick<INode, "runnerVersion" | "runnerProtocol" | "runnerImage" | "role">;

/** Whether the panel serves a node's runner, as its record says; null before the runner said its version. */
export function recordedSupport(node: Recorded): RunnerSupport | null {
  if (!node.runnerVersion) return null;
  return runnerSupport(
    {
      version: node.runnerVersion,
      protocol: node.runnerProtocol ?? PROTOCOL_UNNAMED,
      image: node.runnerImage ?? null,
      role: node.role ?? "servers",
    },
    panelFacts(),
  );
}

/**
 * Whether the panel can order the update, or it is done by hand on the node.
 * Not for a CloudNet node: its runner is not an image (its update comes with
 * its own order, PR D).
 */
export function updatesItself(node: Recorded): boolean {
  if ((node.role ?? "servers") !== "servers") return false;
  return (node.runnerProtocol ?? PROTOCOL_UNNAMED) >= UPDATES_ITSELF_FROM;
}

async function audit(actor: mongoose.Types.ObjectId | string, details: Record<string, unknown>): Promise<void> {
  await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action: "NODE_UPDATED", actor, details });
}

function timedOut(update: NodeUpdate, now = Date.now()): boolean {
  return now - new Date(update.at).getTime() > UPDATE_TIMEOUT_MS;
}

/**
 * Work on a node that replacing its runner would cut (the backup worker runs
 * in the runner's container, and files move through it): backup jobs of its
 * servers, restores into them, moves from or to it, and runs of "empty this
 * host" from or to it. Null when there is none, otherwise what runs.
 */
export async function workOnNode(nodeId: string): Promise<string | null> {
  const servers = await ServerModel.find({ host: nodeId }).select("_id restoringSince").lean<
    { _id: mongoose.Types.ObjectId; restoringSince?: Date | null }[]
  >();
  const ids = servers.map((server) => server._id.toString());
  const [jobs, moves, runs] = await Promise.all([
    ids.length > 0
      ? AsyncJobModel.countDocuments({ status: { $in: ["pending", "running"] }, "payload.serverId": { $in: ids } })
      : 0,
    ServerMoveModel.countDocuments({ $and: [MOVES_IN_FLIGHT, { $or: [{ from: nodeId }, { to: nodeId }] }] }),
    HostEmptyRunModel.countDocuments({
      state: { $in: ["running", "stopping", "confirming"] },
      $or: [{ from: nodeId }, { to: nodeId }],
    }),
  ]);
  const restores = servers.filter((server) => server.restoringSince).length;
  const parts = [
    jobs > 0 ? `${jobs} backup job(s)` : null,
    restores > 0 ? `${restores} restore(s)` : null,
    moves > 0 ? `${moves} move(s) of a server` : null,
    runs > 0 ? `${runs} run(s) of "empty this host"` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(", ") : null;
}

/** Ends the update of a node as failed, once: logged with why. */
async function failUpdate(nodeId: string, at: Date, error: string): Promise<void> {
  const node = await NodeModel.findOneAndUpdate(
    { _id: nodeId, "update.state": "running", "update.at": at },
    { $set: { "update.state": "failed", "update.error": error.slice(0, 500) } },
    { new: true },
  ).lean<INode>();
  if (!node?.update) return;
  await audit(node.update.by, {
    nodeId,
    nodeName: node.name,
    result: "failed",
    from: node.update.fromVersion ?? "",
    image: node.update.to,
    error: error.slice(0, 500),
  });
}

/**
 * Starts the update of a node's runner to the panel's runner image: checked
 * and put on record here, the order given in the background (the runner
 * pulls the image before it answers, which can take minutes).
 */
export async function startRunnerUpdate(nodeId: string, actorId: string): Promise<{ state: "updating" }> {
  const image = runnerImage();
  if (!image) {
    throw new HttpError(409, "This panel has no runner image pinned by digest (AETHERA_RUNNER_IMAGE)", "NO_RUNNER_IMAGE");
  }
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  const node = await NodeModel.findById(nodeId).lean<INode>();
  if (!node || node.state !== "active") throw notFound("Node not found");
  if ((node.role ?? "servers") !== "servers") {
    throw new HttpError(409, "This is a CloudNet node: its runner is not updated with an image", "WRONG_ROLE");
  }
  if (!isConnected(nodeId, node.lastSeenAt)) {
    throw new HttpError(409, "The node cannot be reached right now", "NODE_UNREACHABLE");
  }
  if (!updatesItself(node)) {
    throw new HttpError(
      409,
      "This runner is too old to update itself: run the install command with --update on the node",
      "UPDATE_BY_HAND",
    );
  }
  if (recordedSupport(node) === "too-new") {
    throw new HttpError(409, "The runner on this node is newer than this panel: update the panel first", "RUNNER_TOO_NEW");
  }
  const busy = await workOnNode(nodeId);
  if (busy) {
    throw new HttpError(
      409,
      `Work runs on this node (${busy}): its runner is updated once that has ended, so nothing is cut off`,
      "NODE_BUSY",
    );
  }
  const at = new Date();
  const update: NodeUpdate = {
    to: image,
    ...(node.runnerImage ? { from: node.runnerImage } : {}),
    ...(node.runnerVersion ? { fromVersion: node.runnerVersion } : {}),
    by: new mongoose.Types.ObjectId(actorId),
    at,
    state: "running",
  };
  const claimed = await NodeModel.updateOne(
    {
      _id: nodeId,
      state: "active",
      $or: [
        { update: { $exists: false } },
        { "update.state": "failed" },
        { "update.at": { $lt: new Date(at.getTime() - UPDATE_TIMEOUT_MS) } },
      ],
    },
    { $set: { update } },
  );
  if (claimed.modifiedCount !== 1) throw new HttpError(409, "An update of this runner is under way", "UPDATE_RUNNING");

  void orderUpdate(nodeId, image, at).catch((err) => console.error("[nodes] Ordering a runner's update failed:", err));
  return { state: "updating" };
}

async function orderUpdate(nodeId: string, image: string, at: Date): Promise<void> {
  let answer: { state: "current" | "updating" };
  try {
    answer = (await sendOrder(nodeId, "node.update", { image }, orderTimeoutMs("node.update", {}))) as typeof answer;
  } catch (err) {
    const why = err instanceof OrderError ? (err.detail ?? err.message) : err instanceof Error ? err.message : String(err);
    await failUpdate(nodeId, at, `The runner could not be updated: ${why}`);
    return;
  }
  // It runs that image already: nothing to log.
  if (answer.state === "current") {
    await NodeModel.updateOne({ _id: nodeId, "update.state": "running", "update.at": at }, { $unset: { update: 1 } });
  }
}

/**
 * Starts the update of every runner that has one waiting and can take the
 * order, one after another. The ones it cannot (away, too old, an update
 * under way) are left, with why.
 */
export async function startAllRunnerUpdates(
  actorId: string,
): Promise<{ started: string[]; skipped: { nodeId: string; reason: string }[] }> {
  if (!runnerImage()) {
    throw new HttpError(409, "This panel has no runner image pinned by digest (AETHERA_RUNNER_IMAGE)", "NO_RUNNER_IMAGE");
  }
  await connectDB();
  // Servers nodes only (one from before roles is one): a CloudNet runner is not an image.
  const nodes = await NodeModel.find({ state: "active", ...roleFilter("servers") }).lean<INode[]>();
  const started: string[] = [];
  const skipped: { nodeId: string; reason: string }[] = [];
  for (const node of nodes) {
    const support = recordedSupport(node);
    if (support === "current" || support === null) continue;
    const nodeId = node._id.toString();
    try {
      await startRunnerUpdate(nodeId, actorId);
      started.push(nodeId);
    } catch (err) {
      skipped.push({ nodeId, reason: err instanceof HttpError && err.code ? err.code : "FAILED" });
    }
  }
  return { started, skipped };
}

/**
 * What a runner says of itself when the panel asks (presence.ts): the end of
 * an update the panel ordered, or one done by hand.
 */
export async function noteRunnerVersion(
  nodeId: string,
  said: RunnerVersion,
  before: { runnerVersion?: string; runnerImage?: string } | null,
): Promise<void> {
  await connectDB();
  const node = await NodeModel.findById(nodeId).lean<INode>();
  if (!node || node.state !== "active") return;
  // A CloudNet runner has no image to follow (its CloudNet version is kept by presence).
  if ((node.role ?? "servers") !== "servers") return;
  const now = imageDigest(said.image);
  const update = node.update;

  if (update?.state === "running") {
    if (now && now === imageDigest(update.to)) {
      const done = await NodeModel.findOneAndUpdate(
        { _id: nodeId, "update.state": "running", "update.at": update.at },
        { $unset: { update: 1 } },
      );
      if (done) {
        await audit(update.by, {
          nodeId,
          nodeName: node.name,
          result: "updated",
          from: update.fromVersion ?? "",
          to: said.version,
          image: update.to,
        });
      }
    } else if (said.updateFailed && imageDigest(said.updateFailed.image) === imageDigest(update.to)) {
      await failUpdate(nodeId, update.at, said.updateFailed.error);
    } else if (timedOut(update)) {
      await failUpdate(nodeId, update.at, "The runner did not come back with the new image in time");
    }
    return;
  }

  // Updated by hand on the node: its image changed without an update the panel ordered.
  const was = imageDigest(before?.runnerImage);
  if (was && now && was !== now) {
    // Done on the node, by whoever is root there: no user of the panel.
    await audit(node._id, {
      nodeId,
      nodeName: node.name,
      result: "updated",
      byHand: true,
      from: before?.runnerVersion ?? "",
      to: said.version,
      image: said.image,
    });
  }
}

/** Updates whose runner never came back: ended as failed (asked when the list of nodes is shown). */
export async function settleRunnerUpdates(): Promise<void> {
  await connectDB();
  const stale = await NodeModel.find({
    "update.state": "running",
    "update.at": { $lt: new Date(Date.now() - UPDATE_TIMEOUT_MS) },
  })
    .select("update")
    .lean<INode[]>();
  for (const node of stale) {
    if (node.update) await failUpdate(node._id.toString(), node.update.at, "The runner did not come back with the new image in time");
  }
}

declare global {
  var aetheraRunnerUpdates: (() => void) | undefined;
}

/** Follows what runners say of themselves for their updates (at boot; once). */
export function watchRunnerUpdates(): void {
  globalThis.aetheraRunnerUpdates ??= onRunnerVersion((nodeId, said, before) =>
    noteRunnerVersion(nodeId, said, before),
  );
}
