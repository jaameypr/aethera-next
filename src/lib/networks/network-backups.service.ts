import "server-only";

import mongoose from "mongoose";
import {
  BACKUP_JOBS_MAX,
  type BackupKept,
  type BackupList,
  type BackupMade,
  type BackupRestored,
} from "@/host/protocol/cloudnet-files";
import { TRANSFER_MAX_BYTES } from "@/host/protocol/messages";
import { HttpError, publicError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { NetworkModel, type INetwork } from "@/lib/db/models/network";
import { NetworkBackupModel, type INetworkBackup } from "@/lib/db/models/network-backup";
import { NodeModel } from "@/lib/db/models/node";
import { UserModel } from "@/lib/db/models/user";
import { assertCloudnetReachable, cloudnetDiskOrder } from "@/lib/nodes/cloudnet.service";
import { isOnline } from "@/lib/nodes/presence";
import { assertTransferRoom, receiveForOrder, type TransferPurpose } from "@/lib/nodes/transfer";
import { endUnmade, endUnseen, markBackupEntry, settleBackupsOfNode } from "./backups-of-node";
import { cloudnetUpdatesNode } from "./cloudnet-update";
import { canonicalId, objectIdOf } from "./ids";
import {
  BACKUP_DAYS_MAX,
  BACKUP_KEEP_MAX,
  type BackupProblem,
  type BackupRow,
  type BackupRule,
  type BackupsAnswer,
  type BackupsElsewhere,
} from "./network-backup-types";
import { assertStillHolding, whileHolding, type NetworkAccess } from "./network-access";
import { changeWithEntry } from "./network-log";
import { listServiceRecords } from "./service-records";
import { loggedOrder, nothingChanged, servicePlace, withEntry, type LoggedPlace, type ServicePlace } from "./service-disk";

/**
 * The backups of a network's static services (#61). The archives are on the
 * services' nodes, made and restored by the runners there
 * (host/cloudnet/backups); a record here says what each is.
 *
 * Making one and restoring one take as long as the world is large. The
 * request is answered once the node was asked, and the page asks for the
 * list again and again. What a node did while nobody here waited for it (the
 * panel was stopped, the line broke) is learned from the node's own list:
 * `learn` compares the two.
 */

/** A node's list is not asked for again within this. */
const NODE_LIST_FRESH_MS = 8_000;
/** How long a page waits for what the nodes say; the records are shown either way. */
const LEARN_WAIT_MS = 4_000;
/** Records in one answer. */
export const BACKUP_ROWS_MAX = 1000;
/** Records a node's word alone makes (adopt), per node: it names the ids. */
export const ADOPTED_PER_NODE_MAX = 200;

interface Working {
  /** Backups whose order this process waits for: how it ends is told to it, not learned. */
  orders: Set<string>;
  /** Backups being downloaded, with how many times. */
  downloads: Map<string, number>;
  /** By node: when its list was last asked for, what came of it, and the asking under way. */
  nodes: Map<string, { at: number; problem: string | null; now: Promise<void> | null }>;
  /** Nodes that named more unknown backups than are taken over: said once. */
  overfull: Set<string>;
}

declare global {
  var aetheraNetworkBackups: Working | undefined;
}

// The panel is one process; its routes may each have a copy of this module.
function working(): Working {
  return (globalThis.aetheraNetworkBackups ??= { orders: new Set(), downloads: new Map(), nodes: new Map(), overfull: new Set() });
}

/** For tests: as after a restart of the panel. */
export function forgetNetworkBackups(): void {
  globalThis.aetheraNetworkBackups = undefined;
}

const busy = (text: string) => new HttpError(409, text, "BACKUP_BUSY");
const gone = () => new HttpError(404, "Backup not found", "BACKUP_NOT_FOUND");
const codeOf = (err: unknown): string => (publicError(err).code ?? "FAILED").slice(0, 64);

type BackupDoc = Pick<
  INetworkBackup,
  "_id" | "network" | "service" | "node" | "createdBy" | "state" | "error" | "size" | "bytes" | "entries" | "skipped" | "cut" | "saved" | "restore" | "createdAt"
>;

// ---------------------------------------------------------------------------
// What the nodes say
// ---------------------------------------------------------------------------

const facts = ({ size, bytes, entries, skipped, cut, saved }: BackupMade) => ({ size, bytes, entries, skipped, cut, saved });

/**
 * Brings the records of a node's backups in line with the node's own list.
 * The records are read first and the list after, and a record is changed
 * only while it is still as it was read: what was learned of it meanwhile is
 * never taken back.
 */
async function learn(networkId: string, nodeId: string): Promise<BackupList> {
  await connectDB();
  const network = new mongoose.Types.ObjectId(networkId);
  const node = new mongoose.Types.ObjectId(nodeId);
  const waited = new Set(working().orders);
  const records = await NetworkBackupModel.find({ network, node }).lean<BackupDoc[]>();
  const list = await cloudnetDiskOrder<BackupList>(nodeId, "cloudnet.backups.list", {});
  const kept = new Map(list.backups.map((b) => [b.backup, b]));
  const running = new Map(list.running.map((r) => [r.backup, r.work]));
  const left = new Map(list.left.map((l) => [l.backup, l]));

  for (const record of records) {
    const id = record._id.toString();
    // Its order may not have been with the node yet when it made the list.
    if (waited.has(id) || working().orders.has(id)) continue;
    const there = kept.get(id);
    if (record.state !== "ready" && there?.service === record.service) {
      const ready = await NetworkBackupModel.findOneAndUpdate(
        { _id: record._id, state: record.state },
        { $set: { state: "ready", error: null, ...facts(there) } },
        { returnDocument: "after" },
      ).lean<BackupDoc>();
      if (record.state === "creating" && ready) await applyRule(networkId, ready);
    } else if (record.state === "creating" && running.get(id) !== "create") {
      await endUnmade(record);
    } else if (isAdopted(record) && !there) {
      // The node's word alone made this record, and the node's word ends it.
      await NetworkBackupModel.deleteOne({ _id: record._id, createdBy: null });
      continue;
    } else if (record.state === "ready" && !there) {
      await NetworkBackupModel.updateOne({ _id: record._id, state: "ready" }, { $set: { state: "missing" } });
    }
    if (record.restore?.state === "running" && running.get(id) !== "restore") await endUnseen(record);
    const open = left.get(id);
    const todo = open?.service === record.service ? { start: open.start, maintenance: open.maintenance } : null;
    const known = record.restore?.left ?? null;
    if (record.restore && (todo?.start !== known?.start || todo?.maintenance !== known?.maintenance)) {
      await NetworkBackupModel.updateOne({ _id: record._id, "restore.at": record.restore.at }, { $set: { "restore.left": todo } });
    }
  }
  const mine = new Set(records.map((r) => r._id.toString()));
  const adopted = records.filter((r) => isAdopted(r) && kept.has(r._id.toString())).length;
  await adopt(network, node, list.backups.filter((b) => !mine.has(b.backup)), ADOPTED_PER_NODE_MAX - adopted);
  return list;
}

/** Nobody made it through this panel: all that is known of it is the node's word (adopt). */
const isAdopted = (record: Pick<BackupDoc, "createdBy">) => !record.createdBy;

/**
 * Records for backups the node keeps and the panel knows nothing of (its
 * database is older than they are): without one, nobody could delete them.
 * Only those of services it knows on that node, and only so many: what a
 * node says is not to fill the database. An id that is another network's is
 * left alone.
 */
async function adopt(network: mongoose.Types.ObjectId, node: mongoose.Types.ObjectId, named: BackupKept[], room: number): Promise<void> {
  if (named.length === 0) return;
  const here = new Set((await listServiceRecords(network.toString())).filter((s) => s.nodeId === node.toString()).map((s) => s.name));
  const ofHere = named.filter((b) => here.has(b.service)).sort((a, b) => b.createdAt - a.createdAt);
  const unknown = ofHere.slice(0, Math.max(0, room));
  const { overfull } = working();
  if (ofHere.length > unknown.length && !overfull.has(node.toString())) {
    overfull.add(node.toString());
    console.warn(
      `[networks] Node ${node} names more backups the panel knows nothing of than the ${ADOPTED_PER_NODE_MAX} it takes over: the others are not shown.`,
    );
  }
  if (unknown.length === 0) return;
  const ids = unknown.map((b) => new mongoose.Types.ObjectId(b.backup));
  const found = await NetworkBackupModel.find({ _id: { $in: ids } }).select("_id").lean<Pick<INetworkBackup, "_id">[]>();
  const known = new Set(found.map((r) => r._id.toString()));
  const rows = unknown
    .filter((b) => !known.has(b.backup))
    .map((b) => ({
      _id: new mongoose.Types.ObjectId(b.backup),
      network,
      service: b.service,
      node,
      createdBy: null,
      state: "ready" as const,
      ...facts(b),
      // The node's clock may say anything.
      createdAt: new Date(Math.min(b.createdAt, Date.now())),
    }));
  if (rows.length === 0) return;
  await NetworkBackupModel.insertMany(rows, { ordered: false }).catch((err: { code?: unknown }) => {
    if (err.code !== 11000) throw err;
  });
}

/** `learn` for a page: once in a while per node, and how it went is kept, not thrown. */
function learnNow(networkId: string, nodeId: string): Promise<void> {
  const { nodes } = working();
  const last = nodes.get(nodeId);
  if (last?.now) return last.now;
  if (last && Date.now() - last.at < NODE_LIST_FRESH_MS) return Promise.resolve();
  const entry = { at: Date.now(), problem: last?.problem ?? null, now: null as Promise<void> | null };
  nodes.set(nodeId, entry);
  entry.now = learn(networkId, nodeId)
    .then(
      () => void (entry.problem = null),
      (err: unknown) => void (entry.problem = codeOf(err)),
    )
    .finally(() => {
      entry.now = null;
      entry.at = Date.now();
    });
  return entry.now;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

interface NodeFacts {
  name: string;
  reachable: boolean;
  /** It left the network: nothing on it can be reached any more. */
  removed: boolean;
}

/** The network's nodes by id, the removed ones too: an old backup may be on one. */
async function nodesOf(networkId: string): Promise<Map<string, NodeFacts>> {
  const docs = await NodeModel.find({ network: new mongoose.Types.ObjectId(networkId), role: "cloudnet" })
    .select("name state lastSeenAt")
    .lean<{ _id: mongoose.Types.ObjectId; name: string; state: string; lastSeenAt: Date | null }[]>();
  return new Map(
    docs.map((n) => {
      const id = n._id.toString();
      return [
        id,
        { name: n.name, reachable: n.state === "active" && isOnline(id, n.lastSeenAt), removed: n.state === "removed" || n.state === "revoked" },
      ];
    }),
  );
}

const GONE_NODE: NodeFacts = { name: "?", reachable: false, removed: true };

type RuleDoc = Pick<INetwork, "backupRule">;
const ruleOf = (doc: RuleDoc | null): BackupRule => ({ keep: doc?.backupRule?.keep ?? null, days: doc?.backupRule?.days ?? null });

/** The backups of all static services of the network, the newest first, or of `service` alone. */
export async function listNetworkBackups(access: NetworkAccess, service?: string): Promise<BackupsAnswer> {
  await connectDB();
  const nodes = await nodesOf(access.id);
  const reachable = [...nodes].filter(([, n]) => n.reachable);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(reachable.map(([id]) => learnNow(access.id, id))),
    new Promise((resolve) => (timer = setTimeout(resolve, LEARN_WAIT_MS))),
  ]);
  clearTimeout(timer);

  const network = new mongoose.Types.ObjectId(access.id);
  const docs = await NetworkBackupModel.find({ network, ...(service !== undefined ? { service } : {}) })
    .sort({ createdAt: -1, _id: -1 })
    .limit(BACKUP_ROWS_MAX + 1)
    .lean<BackupDoc[]>();
  const shown = docs.slice(0, BACKUP_ROWS_MAX);
  const makers = [...new Set(shown.flatMap((d) => (d.createdBy ? [d.createdBy.toString()] : [])))];
  const users = await UserModel.find({ _id: { $in: makers } })
    .select("username")
    .lean<{ _id: mongoose.Types.ObjectId; username: string }[]>();
  const names = new Map(users.map((u) => [u._id.toString(), u.username]));
  const problems = reachable.flatMap(([id, node]): BackupProblem[] => {
    const code = working().nodes.get(id)?.problem;
    return code ? [{ node: node.name, code }] : [];
  });
  return {
    backups: shown.map((d) => toRow(d, nodes.get(d.node.toString()) ?? GONE_NODE, names)),
    more: docs.length > BACKUP_ROWS_MAX,
    rule: ruleOf(await NetworkModel.findById(network).select("backupRule").lean<RuleDoc>()),
    problems,
    elsewhere: await elsewhereOf(access.id, shown, nodes),
  };
}

/**
 * The services that are on another node now than backups of them: one that
 * CloudNet started elsewhere began with an empty folder there, and neither
 * its files nor its backups came along. Without those on a node that is
 * removed: nothing can be done with them.
 */
async function elsewhereOf(networkId: string, backups: BackupDoc[], nodes: Map<string, NodeFacts>): Promise<BackupsElsewhere[]> {
  if (nodes.size < 2) return [];
  const on = new Map<string, Set<string>>();
  for (const { service, node, state } of backups) {
    const id = node.toString();
    if (state !== "ready" || (nodes.get(id) ?? GONE_NODE).removed) continue;
    on.set(service, (on.get(service) ?? new Set()).add(id));
  }
  return (await listServiceRecords(networkId)).flatMap(({ name, nodeId }): BackupsElsewhere[] => {
    const now = nodeId !== null && nodes.get(nodeId);
    const others = [...(on.get(name) ?? [])].filter((id) => id !== nodeId).map((id) => nodes.get(id)!.name);
    return now && others.length > 0 ? [{ service: name, node: now.name, backupsOn: others.sort() }] : [];
  });
}

function toRow(d: BackupDoc, node: NodeFacts, users: Map<string, string>): BackupRow {
  return {
    id: d._id.toString(),
    service: d.service,
    state: d.state,
    error: d.error ?? null,
    size: d.size,
    bytes: d.bytes,
    skipped: d.skipped,
    cut: d.cut ?? 0,
    saved: d.saved ?? null,
    createdAt: new Date(d.createdAt).toISOString(),
    createdBy: (d.createdBy && users.get(d.createdBy.toString())) || null,
    node: { name: node.name, reachable: node.reachable, removed: node.removed },
    restore: d.restore
      ? {
          state: d.restore.state,
          at: new Date(d.restore.at).toISOString(),
          started: d.restore.started ?? null,
          error: d.restore.error ?? null,
          left: d.restore.left ? { start: d.restore.left.start, maintenance: d.restore.left.maintenance ?? null } : null,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Making one
// ---------------------------------------------------------------------------

/** Refuses a job the node would refuse: its CloudNet is updated, one of this service runs, or as many as it takes. */
async function assertNodeFree(networkId: string, nodeId: string, service: string): Promise<void> {
  if (await cloudnetUpdatesNode(networkId, nodeId)) throw new HttpError(409, "CloudNet is being updated on this node", "NODE_UPDATING");
  const { running } = await learn(networkId, nodeId);
  if (running.some((r) => r.service === service)) throw busy("A backup of this service is being made or restored");
  if (running.length >= BACKUP_JOBS_MAX) throw busy("This node makes or restores as many backups as it takes at once");
}

/**
 * Has the node make a backup of the service, and answers its id once the
 * node was asked. Refused at once: a node that is away or whose runner is too
 * old, and one that is busy with this service or with as many as it takes.
 */
export async function createServiceBackup(place: ServicePlace, userId: string): Promise<{ id: string }> {
  const { access, node, service } = place;
  await assertNodeFree(access.id, node.id, service.name);
  const _id = new mongoose.Types.ObjectId();
  const id = _id.toString();
  const { orders } = working();
  orders.add(id);
  try {
    await withEntry(place, "NETWORK_BACKUP_CREATED", userId, { backup: id }, async () => {
      try {
        await NetworkBackupModel.create({ _id, network: access.id, service: service.name, node: node.id, createdBy: userId, state: "creating" });
      } catch (err) {
        if ((err as { code?: unknown }).code === 11000) throw busy("A backup of this service is being made");
        throw err;
      }
    });
  } catch (err) {
    orders.delete(id);
    throw err;
  }
  // Not awaited: the page asks for the list.
  void make(place, id)
    .catch((err: unknown) => console.error(`[networks] The end of backup ${id} could not be recorded:`, err))
    .finally(() => orders.delete(id));
  return { id };
}

/**
 * Failures of the order that do not say how its job ended: the line broke,
 * or the runner that had it is gone, and the one after it knows only that
 * the order was given. The node's list says what became of it.
 */
const OUTCOME_OPEN = new Set(["HOST_UNREACHABLE", "ALREADY_TAKEN", "ANSWER_GONE"]);

async function make({ access, node, service }: ServicePlace, id: string): Promise<void> {
  let made: BackupMade;
  try {
    made = await cloudnetDiskOrder<BackupMade>(node.id, "cloudnet.backups.create", { service: service.name, backup: id });
  } catch (err) {
    const error = codeOf(err);
    if (OUTCOME_OPEN.has(error)) return endIfGone(node.id);
    await NetworkBackupModel.updateOne({ _id: id, state: "creating" }, { $set: { state: "failed", error } });
    await markBackupEntry(access.id, "NETWORK_BACKUP_CREATED", id, "failed", error);
    return;
  }
  const ready = await NetworkBackupModel.findOneAndUpdate(
    { _id: id, state: "creating" },
    { $set: { state: "ready", ...facts(made) } },
    { returnDocument: "after" },
  ).lean<BackupDoc>();
  if (ready) await applyRule(access.id, ready);
}

/**
 * Nobody heard the end of a job: the node may still be at it, and says so
 * once it is back. Not one whose key was taken away just then: it
 * never comes back, and its records may have been settled before this one was
 * written.
 */
async function endIfGone(nodeId: string): Promise<void> {
  if (!(await NodeModel.exists({ _id: nodeId, state: "active" }))) await settleBackupsOfNode(nodeId);
}

// ---------------------------------------------------------------------------
// The one a request names
// ---------------------------------------------------------------------------

interface Held {
  doc: BackupDoc;
  id: string;
  node: { id: string } & NodeFacts;
}

async function backupOf(access: NetworkAccess, backupId: string): Promise<Held> {
  const id = canonicalId(backupId);
  if (!id) throw gone();
  await connectDB();
  const doc = await NetworkBackupModel.findOne({ _id: id, network: new mongoose.Types.ObjectId(access.id) }).lean<BackupDoc>();
  if (!doc) throw gone();
  const nodeId = doc.node.toString();
  return { doc, id, node: { id: nodeId, ...((await nodesOf(access.id)).get(nodeId) ?? GONE_NODE) } };
}

function assertUsable({ doc, node }: Held): void {
  if (doc.state !== "ready") throw new HttpError(409, "This backup is not whole, or not on its node any more", "BACKUP_NOT_READY");
  if (node.removed) throw new HttpError(409, "This backup is on a node that was removed", "BACKUP_NODE_REMOVED");
}

// ---------------------------------------------------------------------------
// Restoring one
// ---------------------------------------------------------------------------

/**
 * Has the node put a backup back into its service, and answers once the node
 * was asked. The node stops the service for it, and leaves the files as they
 * were when it fails.
 */
export async function restoreNetworkBackup(access: NetworkAccess, backupId: string, userId: string): Promise<void> {
  const held = await backupOf(access, backupId);
  assertUsable(held);
  const { doc, id } = held;
  const place = await servicePlace(access, encodeURIComponent(doc.service));
  if (place.node.id !== held.node.id) {
    throw new HttpError(409, "The service is on another node now than this backup", "BACKUP_ON_OTHER_NODE");
  }
  await assertNodeFree(access.id, place.node.id, doc.service);

  const { orders } = working();
  if (orders.has(id)) throw busy("This backup is being made or restored");
  orders.add(id);
  const at = new Date();
  try {
    await withEntry(place, "NETWORK_BACKUP_RESTORED", userId, { backup: id, madeAt: doc.createdAt }, async () => {
      const { modifiedCount } = await NetworkBackupModel.updateOne(
        { _id: doc._id, state: "ready", "restore.state": { $ne: "running" } },
        { $set: { restore: { state: "running", at, by: objectIdOf(userId), started: null, error: null, left: null } } },
      );
      if (modifiedCount !== 1) throw busy("This backup is being restored, or is not there any more");
    });
  } catch (err) {
    orders.delete(id);
    throw err;
  }
  void restore(place, id, at)
    .catch((err: unknown) => console.error(`[networks] The end of the restore of backup ${id} could not be recorded:`, err))
    .finally(() => orders.delete(id));
}

async function restore({ access, node, service }: ServicePlace, id: string, at: Date): Promise<void> {
  const same = { _id: id, "restore.state": "running" as const, "restore.at": at };
  try {
    const { started } = await cloudnetDiskOrder<BackupRestored>(node.id, "cloudnet.backups.restore", { service: service.name, backup: id });
    await NetworkBackupModel.updateOne(same, { $set: { "restore.state": "done", "restore.started": started } });
  } catch (err) {
    const error = codeOf(err);
    if (OUTCOME_OPEN.has(error)) return endIfGone(node.id);
    await NetworkBackupModel.updateOne(same, { $set: { "restore.state": "failed", "restore.error": error } });
    await markBackupEntry(access.id, "NETWORK_BACKUP_RESTORED", id, "failed", error);
  }
}

// ---------------------------------------------------------------------------
// Deleting
// ---------------------------------------------------------------------------

function inUse(doc: Pick<BackupDoc, "_id" | "restore">): boolean {
  const id = doc._id.toString();
  return doc.restore?.state === "running" || working().orders.has(id) || working().downloads.has(id);
}

/** The archive, and then the record. The node says so itself if somebody reads the archive. */
async function removeBoth(nodeId: string, id: string): Promise<void> {
  await cloudnetDiskOrder<void>(nodeId, "cloudnet.backups.remove", { backup: id });
  await NetworkBackupModel.deleteOne({ _id: id });
}

/**
 * Deletes a backup. Of one on a node that left the network, and of one that
 * never came to be, there may be nothing but the record to delete.
 */
export async function removeNetworkBackup(access: NetworkAccess, backupId: string, userId: string): Promise<void> {
  const { doc, id, node } = await backupOf(access, backupId);
  // A removed node makes and restores nothing any more, whatever the record says.
  if (!node.removed && (doc.state === "creating" || inUse(doc))) throw busy("This backup is being made, restored or downloaded");
  const place: LoggedPlace = { access, service: { name: doc.service }, node };
  const details = { backup: id, madeAt: doc.createdAt };
  if (doc.state === "ready" && !node.removed) {
    await loggedOrder(place, "NETWORK_BACKUP_DELETED", userId, details, () => removeBoth(node.id, id));
    return;
  }
  await withEntry(place, "NETWORK_BACKUP_DELETED", userId, { ...details, recordOnly: true }, async () => {
    // Should there be an archive after all, the node's list brings its record back.
    if (node.reachable) await cloudnetDiskOrder<void>(node.id, "cloudnet.backups.remove", { backup: id }).catch(() => {});
    await NetworkBackupModel.deleteOne({ _id: doc._id });
  });
}

/**
 * The network's rule for a service's backups, right after one was made: those
 * over the number kept go, and those that are too old. Only of this service,
 * so one nobody backs up any more keeps the last it has. Never the one just
 * made, and none that is being restored or downloaded.
 *
 * Only those on the node it was made on: after CloudNet started the service
 * on another node, with an empty folder, the good ones are on the one before.
 * And no node's word deletes anything on another, nor does a record that is
 * a node's word alone (adopt) count among those kept. While the server did
 * not confirm that it saved, the last one it did confirm stays as well.
 */
async function applyRule(networkId: string, made: BackupDoc): Promise<void> {
  type Doc = Pick<INetwork, "key" | "name" | "owner" | "backupRule">;
  const network = await NetworkModel.findById(networkId).select("key name owner backupRule").lean<Doc>();
  const { keep, days } = ruleOf(network);
  if (!network || (keep === null && days === null)) return;
  const oldest = days === null ? 0 : Date.now() - days * 24 * 3600_000;
  const ready = await NetworkBackupModel.find({ network: made.network, service: made.service, node: made.node, state: "ready" })
    .sort({ createdAt: -1, _id: -1 })
    .lean<BackupDoc[]>();
  const confirmed = [made, ...ready].find((b) => !isAdopted(b) && b.saved !== "unconfirmed");
  // The one just made counts as one of those kept.
  let newer = 1;
  const over = ready
    .filter((b) => !b._id.equals(made._id))
    .filter((b) => {
      const goes = (keep !== null && newer >= keep) || new Date(b.createdAt).getTime() < oldest;
      if (!isAdopted(b)) newer++;
      return goes && !b._id.equals(confirmed?._id);
    });
  if (over.length === 0) return;
  const nodeId = made.node.toString();
  const node = { id: nodeId, ...((await nodesOf(networkId)).get(nodeId) ?? GONE_NODE) };
  // What cannot be reached now goes after a later backup, and so does what is in use.
  if (!node.reachable) return;
  for (const { _id, createdAt } of over) {
    const id = _id.toString();
    const now = await NetworkBackupModel.findById(_id).select("restore").lean<Pick<BackupDoc, "_id" | "restore">>();
    if (!now || inUse(now)) continue;
    const place: LoggedPlace = { access: { id: networkId, key: network.key, name: network.name }, service: { name: made.service }, node };
    const actor = (made.createdBy ?? network.owner).toString();
    await loggedOrder(place, "NETWORK_BACKUP_DELETED", actor, { backup: id, madeAt: createdAt, byRule: true }, () => removeBoth(node.id, id)).catch(
      (err: unknown) => {
        if (!nothingChanged(err)) console.warn(`[networks] Backup ${id} is more than the network keeps, and could not be deleted:`, err);
      },
    );
  }
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

const purposeOf = (userId: string): TransferPurpose => ({ kind: "user-download", userId });

/** Throws what a download would be refused with now: a browser shows nothing of a refusal. */
export async function checkBackupDownload(access: NetworkAccess, backupId: string, userId: string): Promise<Held> {
  const held = await backupOf(access, backupId);
  assertUsable(held);
  await assertCloudnetReachable(held.node.id);
  assertTransferRoom(held.node.id, purposeOf(userId));
  return held;
}

/** A backup's archive. The node ends it with an error where its bytes are not those that were kept. */
export async function downloadNetworkBackup(
  access: NetworkAccess,
  backupId: string,
  userId: string,
): Promise<{ stream: ReadableStream<Uint8Array>; size: number; filename: string }> {
  const { doc, id, node } = await checkBackupDownload(access, backupId, userId);
  const release = holdDownload(id);
  try {
    const { stream, size } = await receiveForOrder(node.id, purposeOf(userId), { maxBytes: TRANSFER_MAX_BYTES }, ({ transfer }) =>
      cloudnetDiskOrder<void>(node.id, "cloudnet.backups.download", { backup: id, transfer }),
    );
    if (size !== doc.size) {
      await stream.cancel().catch(() => {});
      throw new HttpError(409, "The archive on the node is not the one that was made", "BACKUP_CHANGED");
    }
    const made = new Date(doc.createdAt).toISOString().slice(0, 16).replace("T", "_").replace(":", "-");
    return { stream: releasing(stream, release), size, filename: `${doc.service}_${made}.tar.gz` };
  } catch (err) {
    release();
    throw err;
  }
}

function holdDownload(id: string): () => void {
  const { downloads } = working();
  downloads.set(id, (downloads.get(id) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (downloads.get(id) ?? 1) - 1;
    if (left > 0) downloads.set(id, left);
    else downloads.delete(id);
  };
}

/** `stream` as it is; `release` is called once it ended, however that was. */
function releasing(stream: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) return controller.enqueue(value);
          release();
          controller.close();
        } catch (err) {
          release();
          controller.error(err);
        }
      },
      async cancel(reason) {
        release();
        await reader.cancel(reason);
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

function limitOf(value: unknown, max: number): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new HttpError(400, `A limit is a whole number from 1 to ${max}, or null for none`, "BAD_BACKUP_RULE");
  }
  return value;
}

/** How many backups are kept of each service, and for how many days; null is no limit. It is applied after the next backup. */
export async function setBackupRule(access: NetworkAccess, userId: string, body: { keep?: unknown; days?: unknown }): Promise<BackupRule> {
  const rule = { keep: limitOf(body.keep, BACKUP_KEEP_MAX), days: limitOf(body.days, BACKUP_DAYS_MAX) };
  await connectDB();
  const actor = objectIdOf(userId);
  const before = ruleOf(await NetworkModel.findById(access.id).select("backupRule").lean<RuleDoc>());
  if (before.keep === rule.keep && before.days === rule.days) return rule;
  const network = { networkId: access.id, networkKey: access.key, networkName: access.name };
  const changed = await changeWithEntry(access.id, "NETWORK_BACKUP_RULE_CHANGED", userId, { ...network, ...rule, from: before }, async () => {
    if (!actor) return false;
    // The right is asked for again in the write itself.
    const { matchedCount } = await NetworkModel.updateOne(
      { _id: access.id, ...whileHolding(actor, "network.settings") },
      { $set: { backupRule: rule } },
      { runValidators: true },
    );
    return matchedCount === 1;
  });
  // Lost meanwhile: told as that.
  if (!changed) await assertStillHolding(access.id, userId, "network.settings");
  return rule;
}
