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
import { compareVersions } from "@/host/protocol/semver";
import { OrderError, sendOrder } from "./outbox";
import { isConnected, onRunnerVersion } from "./presence";
import { imageDigest, panelFacts, runnerSupport, type RunnerSupport } from "./runner-support";
import { roleFilter, roleOf } from "./roles";
import { cloudnetRunner, cloudnetSetup, runnerImage } from "./setup";

/**
 * Updating a node's runner (design 6.13). Panel and runner carry the same
 * version; the panel is updated first, then each runner, by the order
 * `node.update` with the panel's runner image, pinned by digest. The runner
 * replaces its own container (host/runner/self-update.ts) and the servers'
 * containers keep running. The update is on the node's record from the order
 * until the runner is back with that image (logged as NODE_UPDATED), or
 * until it failed: the runner said why (also after it was back, when the node
 * went back to the runner before), the order failed, or it did not come back
 * in UPDATE_TIMEOUT_MS. A runner updated by hand on the node (the
 * install command with --update) is logged once the panel sees its new image.
 *
 * A CloudNet runner is an executable, not an image: it is updated by the
 * order `cloudnet.update` with the version and the SHA-256s the panel pins
 * (AETHERA_CLOUDNET_RUNNER), and followed by its version in the same way
 * (host/cloudnet/update.ts, host/cloudnet/helper/update.ts).
 */

/** How long a runner has to come back as the new one. */
export const UPDATE_TIMEOUT_MS = 10 * 60_000;
/** The first protocol whose runners take `node.update`; older ones are updated by hand. */
const UPDATES_ITSELF_FROM = 2;

type Recorded = Pick<INode, "runnerVersion" | "runnerProtocol" | "runnerImage" | "role">;

/**
 * Whether the panel serves a node's runner, as its record says; null before
 * the runner said its version. A CloudNet node has the version from its
 * enrollment and the protocol from its first session, minutes later (its
 * install goes on in between): null until then, not a runner from before the
 * protocol had a number, of which no CloudNet node has one.
 */
export function recordedSupport(node: Recorded): RunnerSupport | null {
  if (!node.runnerVersion) return null;
  if (roleOf(node) === "cloudnet" && node.runnerProtocol === undefined) return null;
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
 * Not for a role this panel does not know.
 */
export function updatesItself(node: Recorded): boolean {
  const role = roleOf(node);
  if (role !== "servers" && role !== "cloudnet") return false;
  return (node.runnerProtocol ?? PROTOCOL_UNNAMED) >= UPDATES_ITSELF_FROM;
}

async function audit(actor: mongoose.Types.ObjectId | string, details: Record<string, unknown>): Promise<void> {
  await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action: "NODE_UPDATED", actor, details });
}

const NOT_BACK = "The runner did not come back as the new one in time";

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
    ...(roleOf(node) === "cloudnet" ? { to: node.update.to } : { image: node.update.to }),
    error: error.slice(0, 500),
  });
}

/** What a node's runner is updated to (its image, or a CloudNet runner's version), and the order that does it. */
interface Target {
  to: string;
  type: "node.update" | "cloudnet.update";
  args: Record<string, unknown>;
}

/** What this panel updates `node`'s runner to, by its role. Refused when the panel pins none, or does not know the role. */
function targetFor(node: Pick<INode, "role">): Target {
  const role = roleOf(node);
  if (role === "cloudnet") {
    const setup = cloudnetSetup();
    if (!setup.ready) {
      throw new HttpError(
        409,
        setup.reason === "no-cloudnet-runner"
          ? "This panel build has no CloudNet runner: only a release of the panel updates CloudNet nodes"
          : "The panel needs its https address (APP_PUBLIC_URL) to update a CloudNet node",
        setup.reason === "no-cloudnet-runner" ? "NO_CLOUDNET_RUNNER" : "NO_PANEL_URL",
      );
    }
    const { version, sha256 } = setup.runner;
    return { to: version, type: "cloudnet.update", args: { version, sha256 } };
  }
  if (role !== "servers") throw new HttpError(409, "This panel does not know this node's role: it does not update its runner", "WRONG_ROLE");
  const image = runnerImage();
  if (!image) {
    throw new HttpError(409, "This panel has no runner image pinned by digest (AETHERA_RUNNER_IMAGE)", "NO_RUNNER_IMAGE");
  }
  return { to: image, type: "node.update", args: { image } };
}

/**
 * Starts the update of a node's runner to the panel's: checked and put on
 * record here, the order given in the background (the runner pulls or
 * downloads the new one before it answers, which can take minutes).
 */
export async function startRunnerUpdate(nodeId: string, actorId: string): Promise<{ state: "updating" }> {
  if (!mongoose.Types.ObjectId.isValid(nodeId)) throw notFound("Node not found");
  await connectDB();
  const node = await NodeModel.findById(nodeId).lean<INode>();
  if (!node || node.state !== "active") throw notFound("Node not found");
  const target = targetFor(node);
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
  const ahead = target.type === "cloudnet.update" && node.runnerVersion ? (compareVersions(node.runnerVersion, target.to) ?? -1) : -1;
  if (recordedSupport(node) === "too-new" || ahead > 0) {
    throw new HttpError(409, "The runner on this node is newer than this panel: update the panel first", "RUNNER_TOO_NEW");
  }
  // A CloudNet runner takes a newer version only.
  if (ahead === 0) throw new HttpError(409, "The runner on this node is this panel's already", "RUNNER_CURRENT");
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
    to: target.to,
    ...(target.type === "node.update" && node.runnerImage ? { from: node.runnerImage } : {}),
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

  void orderUpdate(nodeId, target, at).catch((err) => console.error("[nodes] Ordering a runner's update failed:", err));
  return { state: "updating" };
}

/**
 * How `cloudnet.update` fails without saying how the update went: the helper
 * restarts the runner 2 s after its answer, which may not have reached the
 * panel then (the new runner does not know the order's answer). The update
 * stays on record until the runner says its version or its failure, or the
 * time is up.
 */
const UPDATE_OUTCOME_OPEN = new Set(["ALREADY_TAKEN", "ANSWER_GONE", "TIMEOUT"]);

async function orderUpdate(nodeId: string, target: Target, at: Date): Promise<void> {
  let answer: { state: "current" | "updating" };
  try {
    answer = (await sendOrder(nodeId, target.type, target.args, orderTimeoutMs(target.type, {}))) as typeof answer;
  } catch (err) {
    if (target.type === "cloudnet.update" && err instanceof OrderError && UPDATE_OUTCOME_OPEN.has(err.code)) return;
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
  if (!runnerImage() && !cloudnetRunner()) {
    throw new HttpError(409, "This panel has no runner image pinned by digest (AETHERA_RUNNER_IMAGE)", "NO_RUNNER_IMAGE");
  }
  await connectDB();
  // Of the roles this panel knows: what it cannot name it does not update.
  const nodes = await NodeModel.find({ state: "active", $or: [roleFilter("servers"), roleFilter("cloudnet")] }).lean<INode[]>();
  const started: string[] = [];
  const skipped: { nodeId: string; reason: string }[] = [];
  for (const node of nodes) {
    const support = recordedSupport(node);
    if (support === "current" || support === "newer" || support === null) continue;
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
  const role = roleOf(node);
  if (role !== "servers" && role !== "cloudnet") return;
  // Which runner it is: a CloudNet runner's version, a servers runner's image.
  const cloudnet = role === "cloudnet";
  const idOf = (what: string | undefined) => (cloudnet ? (what ?? null) : imageDigest(what));
  const now = idOf(cloudnet ? said.version : said.image);
  const failed = said.updateFailed && idOf("version" in said.updateFailed ? said.updateFailed.version : said.updateFailed.image);
  const update = node.update;
  const reached = !!update && !!now && now === idOf(update.to);

  if (update?.state === "running") {
    if (reached) {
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
          ...(cloudnet ? {} : { image: update.to }),
        });
      }
    } else if (said.updateFailed && failed && failed === idOf(update.to)) {
      await failUpdate(nodeId, update.at, said.updateFailed.error);
    } else if (timedOut(update)) {
      await failUpdate(nodeId, update.at, NOT_BACK);
    }
    return;
  }

  // The runner of an update that failed is there after all (by hand, or late): nothing failed any more.
  if (reached) {
    await NodeModel.updateOne({ _id: nodeId, "update.state": "failed", "update.at": update.at }, { $unset: { update: 1 } });
  }

  const was = idOf(cloudnet ? before?.runnerVersion : before?.runnerImage);
  if (said.updateFailed && was && now && was !== now && failed === was) {
    // It went back from the runner the panel had seen, and whose update it
    // had logged as done: the node's helper saw no session of it (what it
    // looks for is in the runner's own folder). Failed after all, and said
    // by the node, not by whoever ordered it.
    const error = said.updateFailed.error.slice(0, 500);
    const to = "version" in said.updateFailed ? said.updateFailed.version : said.updateFailed.image;
    const update: NodeUpdate = { to, fromVersion: said.version, by: node._id, at: new Date(), state: "failed", error };
    const noted = await NodeModel.updateOne({ _id: nodeId, state: "active", "update.state": { $ne: "running" } }, { $set: { update } });
    if (noted.modifiedCount === 1) {
      await audit(node._id, { nodeId, nodeName: node.name, result: "failed", from: said.version, ...(cloudnet ? { to } : { image: to }), error });
    }
    return;
  }

  // Updated by hand on the node: its runner changed without an update the panel ordered.
  if (was && now && was !== now) {
    // Done on the node, by whoever is root there: no user of the panel.
    await audit(node._id, {
      nodeId,
      nodeName: node.name,
      result: "updated",
      byHand: true,
      from: before?.runnerVersion ?? "",
      to: said.version,
      ...(cloudnet ? {} : { image: said.image }),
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
    if (node.update) await failUpdate(node._id.toString(), node.update.at, NOT_BACK);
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
