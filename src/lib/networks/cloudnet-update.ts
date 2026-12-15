import "server-only";

import { randomBytes } from "node:crypto";
import {
  cloudnetRelease,
  compareCloudnetVersions,
  releaseDigest,
  type CloudnetUpdateState,
} from "@/host/protocol/cloudnet-releases";
import { orderTimeoutMs } from "@/host/protocol/messages";
import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork, type INetworkCloudnetUpdate, type INetworkUpdateNode } from "@/lib/db/models/network";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { recordedSupport } from "@/lib/nodes/node-update.service";
import { OrderError, sendOrder } from "@/lib/nodes/outbox";
import { isOnline, onRunnerVersion } from "@/lib/nodes/presence";
import { checkPermission } from "@/lib/services/permission-check";
import { noJobRuns } from "./cluster-job";
import { cloudnetVersionState, noteCloudnetVersion, supportedCloudnetVersions, type CloudnetVersionState } from "./cloudnet-version";
import { sanitizeConsoleLine } from "./console-text";
import { canonicalId, objectIdOf } from "./ids";
import { assertStillHolding, resolveNetworkAccessById, whileHolding, type NetworkAccess } from "./network-access";
import { changeWithEntry, logNetworkAction } from "./network-log";

/**
 * Updating a network's CloudNet (design 6.11, #65): all its active nodes,
 * one after another, by the order `cloudnet.updateCloudnet`. A user with
 * nodes.manage and access to the network starts it, after a warning: on each
 * node CloudNet stops with all its services.
 *
 * The node answers at once and is asked every few seconds how far it is
 * (`cloudnet.updateState`): its CloudNet stops its services one after
 * another, which takes minutes. Where the new version does not answer, the
 * node goes back to the one before by itself; then the rest of the nodes is
 * left as it is, and the update has failed.
 *
 * A node that makes or restores a backup of a service refuses it meanwhile:
 * it is waited for and asked again, and left out when that takes too long.
 * The others are updated all the same, and the update names the one left out.
 *
 * It takes as long as hours: before each node, the rights of who started it
 * are looked at again, and without them no further node is touched.
 *
 * The update is on the network's record from its start: a panel that stops
 * meanwhile goes on following it when it is back. A node's update is told
 * from another one by the id of its order, made here. What a node says of it
 * is shown and logged as plain text and decides nothing else.
 */

/** The longest a node is followed: its download (10 min), its unit's limit (90 min), and a little. */
export const CLOUDNET_UPDATE_MAX_MS = 105 * 60_000;
const POLL_MS = 5_000;
/** How long a node may know nothing of its update: the order may still be on its way, the runner may start. */
const UNKNOWN_MAX_MS = 60_000;
/** How long a backup on a node is waited for, and how often the node is asked; the dialog says it too. */
const BUSY_MAX_MS = 30 * 60_000;
const BUSY_POLL_MS = 30_000;
const LEFT_OUT = "A backup was still being made or restored there, so its CloudNet was left as it was: update it once that is done";
/** How long the end of an update is shown on the page. */
const END_SHOWN_MS = 3 * 24 * 60 * 60_000;
const ERROR_MAX = 500;

/** Failures of the order that do not say whether the node took it: it is asked. */
const OUTCOME_OPEN = new Set(["TIMEOUT", "DROPPED", "ALREADY_TAKEN", "ANSWER_GONE"]);

type NodeDoc = Pick<INode, "_id" | "name" | "state" | "lastSeenAt" | "cloudnetVersion" | "runnerVersion" | "runnerProtocol" | "runnerImage" | "role" | "update">;
const NODE_FIELDS = "_id name state lastSeenAt cloudnetVersion runnerVersion runnerProtocol runnerImage role update";

async function activeNodes(networkId: string): Promise<NodeDoc[]> {
  const nodes = await NodeModel.find({ network: objectIdOf(networkId), role: "cloudnet", state: "active" }).select(NODE_FIELDS).lean<NodeDoc[]>();
  return nodes.sort((a, b) => a.name.localeCompare(b.name));
}

/** Why a network's CloudNet cannot be updated now, and the node it is about. */
export type UpdateBlock =
  | { code: "NO_ACTIVE_NODE" | "CLOUDNET_CURRENT"; node: null }
  | { code: "NODE_UNREACHABLE" | "RUNNER_OUTDATED" | "RUNNER_UPDATE_RUNNING" | "CLOUDNET_NEWER"; node: string };

const BLOCK_TEXT: Record<UpdateBlock["code"], (node: string) => string> = {
  NO_ACTIVE_NODE: () => "This network has no node to update",
  CLOUDNET_CURRENT: () => "All nodes of this network run that CloudNet already",
  NODE_UNREACHABLE: (node) => `Node ${node} cannot be reached right now`,
  RUNNER_OUTDATED: (node) => `The runner of node ${node} is older than this panel: update the runner first`,
  RUNNER_UPDATE_RUNNING: (node) => `The runner of node ${node} is being updated`,
  CLOUDNET_NEWER: (node) => `The CloudNet of node ${node} is newer: none is put back to an older version`,
};

/**
 * The nodes that go to `version`, or why none does. Every node must be ready
 * before the first is touched; those that run it already are left out.
 */
function nodesToUpdate(nodes: NodeDoc[], version: string): { nodes: NodeDoc[] } | { block: UpdateBlock } {
  if (!nodes.length) return { block: { code: "NO_ACTIVE_NODE", node: null } };
  const behind: NodeDoc[] = [];
  for (const node of nodes) {
    const order = node.cloudnetVersion ? compareCloudnetVersions(node.cloudnetVersion, version) : -1;
    if (order === null || order > 0) return { block: { code: "CLOUDNET_NEWER", node: node.name } };
    if (order < 0) behind.push(node);
  }
  if (!behind.length) return { block: { code: "CLOUDNET_CURRENT", node: null } };
  for (const node of behind) {
    if (!isOnline(node._id.toString(), node.lastSeenAt)) return { block: { code: "NODE_UNREACHABLE", node: node.name } };
    if (node.update?.state === "running") return { block: { code: "RUNNER_UPDATE_RUNNING", node: node.name } };
    const support = recordedSupport(node);
    // Only a runner of this panel's version, or a newer one, surely has the version in its list.
    if (support !== "current" && support !== "newer") return { block: { code: "RUNNER_OUTDATED", node: node.name } };
  }
  return { nodes: behind };
}

/** What the Nodes tab says of the network's CloudNet. What only who may update it needs is null for others. */
export interface NetworkCloudnetView {
  version: string | null;
  state: CloudnetVersionState;
  /** What this panel supports, newest first. */
  supported: string[];
  block: UpdateBlock | null;
  update: {
    to: string;
    from: string | null;
    at: string;
    state: INetworkCloudnetUpdate["state"];
    nodes: {
      name: string;
      state: INetworkUpdateNode["state"];
      step: INetworkUpdateNode["step"] | null;
      error: string | null;
      back: boolean | null;
      missing: string[];
      /** CloudNet did not say which static services ran there before. */
      unread: boolean;
    }[];
  } | null;
}

export async function networkCloudnetView(networkId: string, canManage: boolean): Promise<NetworkCloudnetView> {
  await connectDB();
  const supported = supportedCloudnetVersions();
  const [network, nodes] = await Promise.all([
    NetworkModel.findById(networkId).select("cloudnetVersion cloudnetUpdate").lean<Pick<INetwork, "cloudnetVersion" | "cloudnetUpdate">>(),
    activeNodes(networkId),
  ]);
  const version = network?.cloudnetVersion ?? null;
  const update = network?.cloudnetUpdate;
  const shown = update && (update.state === "running" || Date.now() - new Date(update.endedAt ?? update.at).getTime() < END_SHOWN_MS);
  // The node furthest behind says where the network stands; before one said its version, the network's own.
  const states = nodes.map((n) => cloudnetVersionState(n.cloudnetVersion ?? version));
  const state = (["too-new", "needed", "available"] as const).find((s) => states.includes(s)) ?? states[0] ?? cloudnetVersionState(version);
  const open = canManage && update?.state !== "running" ? nodesToUpdate(nodes, supported[0]) : null;
  return {
    version,
    state,
    supported,
    block: open && "block" in open ? open.block : null,
    update: shown
      ? {
          to: update.to,
          from: update.from ?? null,
          at: new Date(update.at).toISOString(),
          state: update.state,
          nodes: update.nodes.map((n) => ({
            name: n.name,
            state: n.state,
            step: n.step ?? null,
            error: canManage ? (n.error ?? null) : null,
            back: n.back ?? null,
            missing: n.missing ?? [],
            unread: n.unread === true,
          })),
        }
      : null,
  };
}

/** Whether the node is being updated now: not one that still waits for its turn, or for a backup there. */
export async function cloudnetUpdatesNode(networkId: string, nodeId: string): Promise<boolean> {
  await connectDB();
  return !!(await NetworkModel.exists({
    _id: objectIdOf(networkId),
    "cloudnetUpdate.state": "running",
    "cloudnetUpdate.nodes": { $elemMatch: { nodeId, state: "running", step: { $ne: "backup" } } },
  }));
}

/** Whether an update of the network's CloudNet is under way. */
export async function cloudnetUpdateRuns(networkId: string): Promise<boolean> {
  await connectDB();
  return !!(await NetworkModel.exists({ _id: objectIdOf(networkId), "cloudnetUpdate.state": "running" }));
}

const details = (network: Pick<INetwork, "_id" | "key" | "name">) => ({
  networkId: network._id.toString(),
  networkKey: network.key,
  networkName: network.name,
});

/**
 * Starts the update of the network's CloudNet to `version`: checked, logged
 * and put on its record here, carried out in the background. Only a version
 * of the list, only when every node is ready, one at a time, and not while
 * the network's cluster is changed, which restarts CloudNet itself.
 */
export async function startNetworkCloudnetUpdate(access: NetworkAccess, actorId: string, version: unknown): Promise<void> {
  const release = typeof version === "string" ? cloudnetRelease(version) : null;
  if (!release) {
    throw new HttpError(400, `This panel updates CloudNet to one of: ${supportedCloudnetVersions().join(", ")}`, "CLOUDNET_VERSION_UNSUPPORTED");
  }
  await connectDB();
  const open = nodesToUpdate(await activeNodes(access.id), release.version);
  if ("block" in open) throw new HttpError(409, BLOCK_TEXT[open.block.code](open.block.node ?? ""), open.block.code);
  const network = await NetworkModel.findById(access.id).select("key name cloudnetVersion").lean<Pick<INetwork, "_id" | "key" | "name" | "cloudnetVersion">>();
  const actor = objectIdOf(actorId);
  if (!network || !actor) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  const update: INetworkCloudnetUpdate = {
    to: release.version,
    from: network.cloudnetVersion ?? null,
    by: actor,
    at: new Date(),
    state: "running",
    nodes: open.nodes.map((n) => ({ nodeId: n._id.toString(), name: n.name, state: "waiting" })),
  };
  const claimed = await changeWithEntry(
    access.id,
    "NETWORK_CLOUDNET_UPDATED",
    actorId,
    { ...details(network), result: "started", from: update.from ?? "?", to: update.to, nodes: update.nodes.map((n) => n.name).join(", ") },
    async () => {
      const res = await NetworkModel.updateOne(
        { _id: network._id, "cloudnetUpdate.state": { $ne: "running" }, $and: [noJobRuns(), whileHolding(actor, "network.view")] },
        { $set: { cloudnetUpdate: update } },
        { runValidators: true },
      );
      return res.modifiedCount === 1;
    },
  );
  if (!claimed) {
    await assertStillHolding(access.id, actorId, "network.view");
    if (!(await cloudnetUpdateRuns(access.id))) {
      throw new HttpError(409, "The network's nodes are being changed already: wait until that is done", "CLUSTER_BUSY");
    }
    throw new HttpError(409, "An update of this network's CloudNet is under way", "CLOUDNET_UPDATE_RUNNING");
  }
  followCloudnetUpdate(access.id);
}

declare global {
  /** The networks whose update this process follows. */
  var aetheraCloudnetUpdates: Set<string> | undefined;
}

/** Follows the update on the network's record to its end, once at a time. */
export function followCloudnetUpdate(networkId: string): void {
  const followed = (globalThis.aetheraCloudnetUpdates ??= new Set());
  if (followed.has(networkId)) return;
  followed.add(networkId);
  void carryOutCloudnetUpdate(networkId)
    .catch((err) => console.error("[networks] Following an update of CloudNet failed:", err))
    .finally(() => followed.delete(networkId));
}

interface Pace {
  pollMs?: number;
  unknownMaxMs?: number;
  maxMs?: number;
  busyPollMs?: number;
  busyMaxMs?: number;
}

/** Carries out, or goes on with, the update on the network's record: node by node, until one fails or each had its turn. */
export async function carryOutCloudnetUpdate(networkId: string, pace: Pace = {}): Promise<void> {
  const id = canonicalId(networkId);
  if (!id) return;
  await connectDB();
  for (;;) {
    const network = await NetworkModel.findOne({ _id: id, "cloudnetUpdate.state": "running" })
      .select("key name cloudnetUpdate")
      .lean<Pick<INetwork, "_id" | "key" | "name"> & { cloudnetUpdate: INetworkCloudnetUpdate }>();
    if (!network) return;
    const update = network.cloudnetUpdate;
    const set = async (fields: Record<string, unknown>) => {
      await NetworkModel.updateOne({ _id: id, "cloudnetUpdate.at": update.at, "cloudnetUpdate.state": "running" }, { $set: fields });
    };
    const end = async (result: "updated" | "failed", more: Record<string, unknown>) => {
      const done = await NetworkModel.findOneAndUpdate(
        { _id: id, "cloudnetUpdate.at": update.at, "cloudnetUpdate.state": "running" },
        {
          $set: {
            "cloudnetUpdate.state": result === "updated" ? "done" : "failed",
            "cloudnetUpdate.endedAt": new Date(),
            ...(result === "updated" ? { cloudnetVersion: update.to } : {}),
          },
        },
      ).select("_id");
      if (done) {
        await logNetworkAction(id, "NETWORK_CLOUDNET_UPDATED", update.by.toString(), {
          ...details(network),
          result,
          from: update.from ?? "?",
          to: update.to,
          ...more,
        });
      }
    };

    const at = update.nodes.findIndex((n) => n.state === "running" || n.state === "waiting");
    const leftOut = update.nodes.filter((n) => n.state === "skipped").map((n) => n.name);
    if (at < 0 && leftOut.length) {
      await end("failed", { nodeName: leftOut.join(", "), error: LEFT_OUT });
      return;
    }
    if (at < 0) {
      const missing = update.nodes.flatMap((n) => n.missing ?? []);
      await end("updated", { nodes: update.nodes.map((n) => n.name).join(", "), ...(missing.length ? { missing: missing.join(", ").slice(0, ERROR_MAX) } : {}) });
      return;
    }
    const field = (name: string) => `cloudnetUpdate.nodes.${at}.${name}`;
    const result = await updateNode(id, update, update.nodes[at], (fields) => set(Object.fromEntries(Object.entries(fields).map(([k, v]) => [field(k), v]))), pace);
    if ("busy" in result) {
      await set({ [field("state")]: "skipped", [field("step")]: "backup" });
      continue;
    }
    const missing = result.missing.map((name) => sanitizeConsoleLine(name));
    if (result.unread) await set({ [field("unread")]: true });
    if (result.ok) {
      await set({ [field("state")]: "done", [field("missing")]: missing });
      // It says so itself within a minute; the page should not call it outdated until then.
      await NodeModel.updateOne({ _id: update.nodes[at].nodeId, state: "active" }, { $set: { cloudnetVersion: update.to } });
      continue;
    }
    const error = sanitizeConsoleLine(result.error).slice(0, ERROR_MAX);
    await set({
      [field("state")]: "failed",
      [field("error")]: error,
      [field("missing")]: missing,
      ...(result.back !== undefined ? { [field("back")]: result.back } : {}),
      ...Object.fromEntries(update.nodes.flatMap((n, i) => (i > at && n.state === "waiting" ? [[`cloudnetUpdate.nodes.${i}.state`, "skipped"]] : []))),
    });
    await end("failed", { nodeName: update.nodes[at].name, error });
    return;
  }
}

type NodeEnd = ({ missing: string[]; unread?: boolean } & ({ ok: true } | { ok: false; error: string; back?: boolean })) | { busy: true };
const failed = (error: string, more: { back?: boolean; missing?: string[]; unread?: boolean } = {}): NodeEnd => ({
  ok: false,
  error,
  missing: more.missing ?? [],
  unread: more.unread,
  ...(more.back !== undefined ? { back: more.back } : {}),
});

/** Whether who started the update still has both rights it takes (the route's). */
async function starterMay(networkId: string, userId: string): Promise<boolean> {
  const access = await resolveNetworkAccessById(networkId, userId);
  return !!access?.permissions.has("network.view") && (await checkPermission(userId, "nodes.manage"));
}

const isActive = async (nodeId: string) => !!(await NodeModel.exists({ _id: nodeId, state: "active" }));
const REVOKED = "The node was revoked during the update";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One node: the order, unless it was given already, and then its word until the update ended there. */
async function updateNode(
  networkId: string,
  update: INetworkCloudnetUpdate,
  node: INetworkUpdateNode,
  note: (fields: Record<string, unknown>) => Promise<void>,
  pace: Pace,
): Promise<NodeEnd> {
  let { orderId, step } = node;
  let orderedAt = node.orderedAt ? new Date(node.orderedAt).getTime() : Date.now();
  let busySince = node.busySince ? new Date(node.busySince).getTime() : null;
  for (let given = node.state !== "waiting" && !!orderId; !given; ) {
    const release = cloudnetRelease(update.to);
    // A panel that was replaced meanwhile may have another list.
    if (!release) return failed(`This panel does not support CloudNet ${update.to} any more`);
    if (!(await starterMay(networkId, update.by.toString()))) {
      return failed("Who started this update may no longer update this network's nodes, so this one was left as it was", { back: true });
    }
    orderId = randomBytes(12).toString("hex");
    orderedAt = Date.now();
    // On record first: a panel that stops now asks the node for exactly this one later.
    await note({ state: "running", orderId, orderedAt: new Date(orderedAt) });
    try {
      const args = { id: orderId, version: release.version, digest: releaseDigest(release) };
      await sendOrder(node.nodeId, "cloudnet.updateCloudnet", args, orderTimeoutMs("cloudnet.updateCloudnet", args));
      given = true;
    } catch (err) {
      given = err instanceof OrderError && OUTCOME_OPEN.has(err.code);
      if (!given && !(err instanceof OrderError && err.code === "BACKUP_BUSY")) {
        const why = err instanceof OrderError ? (err.detail ?? err.message) : err instanceof Error ? err.message : String(err);
        return failed(`The node did not take the update: ${why}`, { back: true });
      }
    }
    if (given) break;
    busySince ??= Date.now();
    if (Date.now() - busySince > (pace.busyMaxMs ?? BUSY_MAX_MS)) return { busy: true };
    // Nothing began there. It is in line again, so a panel that stops now gives it a new order later.
    step = "backup";
    await note({ state: "waiting", step, busySince: new Date(busySince) });
    await pause(pace.busyPollMs ?? BUSY_POLL_MS);
    if (!(await isActive(node.nodeId))) return failed(REVOKED);
  }

  let knownAt = Date.now();
  const until = orderedAt + (pace.maxMs ?? CLOUDNET_UPDATE_MAX_MS);
  for (;;) {
    if (!(await isActive(node.nodeId))) return failed(REVOKED);
    const state = await sendOrder(node.nodeId, "cloudnet.updateState", {}).then(
      (answer) => answer as CloudnetUpdateState,
      () => null,
    );
    if (state?.last && state.last.id === orderId) {
      const { last } = state;
      return last.ok ? { ok: true, missing: last.missing, unread: last.unread } : failed(last.reason ?? "The node did not say why", last);
    }
    if (state === null || state.running?.id === orderId) {
      // A node that cannot be reached goes on by itself.
      knownAt = Date.now();
      if (state?.running && state.running.step !== step) {
        step = state.running.step;
        await note({ step });
      }
    } else if (Date.now() - knownAt > (pace.unknownMaxMs ?? UNKNOWN_MAX_MS)) {
      return failed("The node knows nothing of this update (its runner was restarted before it began)", { back: true });
    }
    if (Date.now() > until) return failed("The node did not say in time how the update ended: look on the node (journalctl -u aethera-cloudnet-update)");
    await pause(pace.pollMs ?? POLL_MS);
  }
}

declare global {
  var aetheraCloudnetVersions: (() => void) | undefined;
}

/** At boot, once: follows what nodes say of their CloudNet, and the updates the panel's last process left under way. */
export async function watchCloudnetUpdates(): Promise<void> {
  globalThis.aetheraCloudnetVersions ??= onRunnerVersion((nodeId, said) => noteCloudnetVersion(nodeId, said));
  await connectDB();
  const open = await NetworkModel.find({ "cloudnetUpdate.state": "running" }).select("_id").lean<Pick<INetwork, "_id">[]>();
  for (const network of open) followCloudnetUpdate(network._id.toString());
}

