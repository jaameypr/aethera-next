import "server-only";

import { randomUUID } from "node:crypto";
import path from "node:path";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import {
  HostEmptyRunModel,
  type EmptyItemState,
  type IEmptyRunItem,
  type IHostEmptyRun,
} from "@/lib/db/models/host-empty-run";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ServerMoveModel, type IServerMove } from "@/lib/db/models/server-move";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { HttpError, badRequest, publicErrorMessage } from "@/lib/api/errors";
import { isHostError } from "@/host/errors";
import type { Host, TransferFor } from "@/host/types";
import { hostFor, isLocalHost, LOCAL_HOST_ID, onHost, placeLocation, recordPath } from "@/lib/hosts";
import { isOnline } from "@/lib/nodes/presence";
import { isOpenTo, isRemovedNode } from "@/lib/nodes/node.service";
import { findPortUse } from "@/lib/services/port-check.service";
import { logAction } from "@/lib/services/project.service";
import { beginMove, confirmOne, driveMove, settleMoves } from "@/lib/services/server-move.service";
import type { EmptyItemStateView, EmptyRunView, MoveHostView } from "@/lib/moves/types";

/**
 * "Empty this host" (design 6.7): every server of a host moves to one
 * target, one after another (server-move.service does each move), and the
 * backups of deleted servers that lie on the host go with them. A server
 * that may not go there (its port is taken, its project may not use the
 * target) is skipped; one that fails stays on the source; neither stops the
 * run. The run can be stopped between two servers. One confirmation at the
 * end removes what every move left on the host.
 *
 * The entry point for other parts of the panel (a panel move's preparation):
 * startHostEmptying, and its route POST /api/nodes/<id>/empty.
 */

const PANEL_WORK: TransferFor = { panelWork: true };

declare global {
  var aetheraHostEmpty: { driver: string; driving: Map<string, Promise<void>> } | undefined;
}

function runs() {
  return (globalThis.aetheraHostEmpty ??= { driver: randomUUID(), driving: new Map() });
}

/** For tests: as after a restart of the panel. */
export function forgetRunDriver(): void {
  runs().driver = randomUUID();
  runs().driving.clear();
}

/** For tests: until the run this process drives now has stopped (at once if none). */
export function runDriven(runId: string): Promise<void> {
  return runs().driving.get(runId) ?? Promise.resolve();
}

function hostOf(id: string): Host {
  return hostFor(id === LOCAL_HOST_ID ? null : { host: id });
}

function reachable(id: string): boolean {
  return id === LOCAL_HOST_ID || isOnline(id);
}

function hostIdOf(record: { host?: string | null }): string {
  return isLocalHost(record) ? LOCAL_HOST_ID : (record.host as string);
}

function notThere(err: unknown): boolean {
  return isHostError(err) && err.code === "NOT_FOUND";
}

async function hostName(id: string): Promise<string> {
  if (id === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  const node = await NodeModel.findById(id).select("name").lean<{ name?: string }>();
  return node?.name ?? id;
}

/** "local" or the id of a node that is not revoked. */
async function knownHost(value: unknown, what: string): Promise<string> {
  if (value === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/.test(value) || (await isRemovedNode(value))) {
    throw badRequest(`${what} is not a host`);
  }
  return value;
}

const RUNNING = ["running", "stopping", "confirming"] as const;

/** What a run handles: the host's servers, then the backups of deleted servers on it. */
async function itemsOf(from: string): Promise<IEmptyRunItem[]> {
  const servers = await ServerModel.find(onHost(from)).sort({ createdAt: 1, _id: 1 }).lean<IServer[]>();
  const existing = await ServerModel.distinct("_id");
  const orphans = await BackupModel.find({
    ...onHost(from),
    status: "completed",
    serverId: { $nin: existing },
  })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  return [
    ...servers.map((s) => ({
      kind: "server" as const,
      refId: s._id,
      name: s.name,
      projectKey: s.projectKey,
      state: "waiting" as const,
    })),
    ...orphans.map((b) => ({
      kind: "backup" as const,
      refId: b._id,
      name: `${b.name} (${b.filename})`,
      state: "waiting" as const,
    })),
  ];
}

/**
 * Starts emptying `from` onto `to` (both "local" or a node's id) in the
 * background. Who may is the caller's business: `nodes.manage` (design 6.10).
 */
export async function startHostEmptying(from: unknown, to: unknown, userId: string): Promise<EmptyRunView> {
  await connectDB();
  const source = await knownHost(from, "The host to empty");
  const target = await knownHost(to, "The target");
  if (source === target) throw badRequest("The target must be another host");
  if (!reachable(source) || !reachable(target)) {
    throw new HttpError(503, "Both hosts must be reachable to empty a host", "HOST_UNREACHABLE");
  }
  if (await HostEmptyRunModel.exists({ from: source, state: { $in: RUNNING } })) {
    throw new HttpError(409, "This host is being emptied already", "EMPTY_RUNNING");
  }
  const run = await HostEmptyRunModel.create({
    from: source,
    to: target,
    startedBy: userId,
    state: "running",
    driver: runs().driver,
    items: await itemsOf(source),
  });
  void driveRun(run._id.toString());
  return (await emptyRunView(source))!;
}

/** Asks the run on `from` to stop after the server it moves now. */
export async function stopHostEmptying(from: unknown): Promise<EmptyRunView> {
  await connectDB();
  const source = await knownHost(from, "The host");
  const stopped = await HostEmptyRunModel.updateOne({ from: source, state: "running" }, { $set: { state: "stopping" } });
  if (stopped.modifiedCount === 0) throw new HttpError(409, "No run of this host can be stopped now", "EMPTY_NOT_RUNNING");
  return (await emptyRunView(source))!;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** Writes to a run's item, as long as the driver the run was read under still drives it. */
async function setItem(
  run: Pick<IHostEmptyRun, "_id" | "driver">,
  index: number,
  set: Partial<IEmptyRunItem>,
): Promise<void> {
  const fields = Object.fromEntries(Object.entries(set).map(([k, v]) => [`items.${index}.${k}`, v]));
  await HostEmptyRunModel.updateOne({ _id: run._id, driver: run.driver ?? null }, { $set: fields });
}

function driveRun(runId: string): Promise<void> {
  const s = runs();
  const running = s.driving.get(runId);
  if (running) return running;
  // Who drives: a process that took the run over (a restart) has another id.
  const me = s.driver;
  const work = (async () => {
    for (;;) {
      const run = await HostEmptyRunModel.findById(runId);
      if (!run || run.driver !== me || s.driver !== me) return;
      if (run.state === "confirming") return confirmRun(run);
      if (run.state === "stopping") return endRun(run, "stopped");
      if (run.state !== "running") return;
      const index = run.items.findIndex((item) => item.state === "waiting");
      if (index < 0) return endRun(run, "done");
      const item = run.items[index];
      await setItem(run, index, { state: "moving" });
      let outcome: { state: EmptyItemState; reason?: string; moveId?: mongoose.Types.ObjectId };
      try {
        outcome =
          item.kind === "server"
            ? await moveServerItem(run, item, (moveId) => setItem(run, index, { moveId }))
            : await moveBackupItem(run, index, item);
      } catch (err) {
        outcome = { state: "failed", reason: publicErrorMessage(err, "The move failed") };
      }
      await setItem(run, index, {
        state: outcome.state,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.moveId ? { moveId: outcome.moveId } : {}),
      });
    }
  })()
    .catch((err) => console.error(`[empty] Run ${runId} failed:`, err))
    .finally(() => {
      if (s.driving.get(runId) === work) s.driving.delete(runId);
    });
  s.driving.set(runId, work);
  return work;
}

/** Refusals that skip a server (it is moved by hand), rather than fail it. */
const SKIPPING = new Set(["PORT_IN_USE", "IDENTIFIER_TAKEN", "NODE_NOT_OPEN", "MOVE_PENDING", "SERVER_BUSY", "BACKUP_RUNNING"]);

async function moveServerItem(
  run: IHostEmptyRun,
  item: IEmptyRunItem,
  started: (moveId: mongoose.Types.ObjectId) => Promise<void>,
): Promise<{ state: EmptyItemState; reason?: string; moveId?: mongoose.Types.ObjectId }> {
  const server = await ServerModel.findById(item.refId).lean<IServer>();
  if (!server) return { state: "skipped", reason: "The server was deleted" };
  if (hostIdOf(server) !== run.from) return { state: "skipped", reason: "The server is not on this host any more" };
  if (run.to !== LOCAL_HOST_ID) {
    const node = await NodeModel.findById(run.to).select("allowedProjects").lean<INode>();
    if (!node || !isOpenTo(node, server.projectKey)) {
      return { state: "skipped", reason: "Its project may not use the target" };
    }
  }
  if (!reachable(run.to)) return { state: "failed", reason: "The target cannot be reached" };
  if (!reachable(run.from)) return { state: "failed", reason: "This host cannot be reached" };
  const ports = [server.port, server.rconPort].filter((p): p is number => typeof p === "number");
  const use = await findPortUse({ ports, host: run.to, exceptServerId: server._id.toString() });
  if (use) return { state: "skipped", reason: `Port ${use.port} is taken on the target` };

  let begun;
  try {
    begun = await beginMove(server._id.toString(), run.to, run.startedBy.toString(), { runId: run._id });
  } catch (err) {
    const code = (err as { code?: string }).code;
    return { state: code && SKIPPING.has(code) ? "skipped" : "failed", reason: publicErrorMessage(err, "The move failed") };
  }
  await started(begun.move._id);
  await begun.done;
  const move = await ServerMoveModel.findById(begun.move._id).lean<IServerMove>();
  if (move?.state === "moved") return { state: "moved", moveId: begun.move._id };
  return { state: "failed", reason: move?.error ?? "The move failed", moveId: begun.move._id };
}

/** A backup of a deleted server: copied, compared by checksum, its record switched. */
async function moveBackupItem(
  run: IHostEmptyRun,
  index: number,
  item: IEmptyRunItem,
): Promise<{ state: EmptyItemState; reason?: string }> {
  const backup = await BackupModel.findById(item.refId).lean();
  if (!backup) return { state: "skipped", reason: "The backup was deleted" };
  if (hostIdOf(backup) !== run.from) return { state: "skipped", reason: "The backup is not on this host any more" };
  if (!reachable(run.to) || !reachable(run.from)) return { state: "failed", reason: "A host cannot be reached" };
  let from: string;
  try {
    from = placeLocation(run.from, backup.path);
  } catch {
    return { state: "skipped", reason: "Its file is not in the backup folder" };
  }
  const to = `${backup.serverId.toString()}/${path.posix.basename(from)}`;
  const toPath = recordPath(run.to, to);
  const source = hostOf(run.from);
  const target = hostOf(run.to);

  const sum = await source.transfer.checksumArchive(from);
  await setItem(run, index, { fromPath: backup.path, toPath, size: sum.size, sha256: sum.sha256 });
  const opened = await source.backups.open(from, PANEL_WORK);
  try {
    await target.backups.receive(to, opened.stream, { size: opened.size, by: PANEL_WORK });
  } catch (err) {
    await opened.stream.cancel().catch(() => {});
    throw err;
  }
  const got = await target.transfer.checksumArchive(to);
  if (got.sha256 !== sum.sha256 || got.size !== sum.size) {
    await target.backups.remove(to).catch(() => {});
    return { state: "failed", reason: "The copy on the target is not the same as the source" };
  }
  await setItem(run, index, { copied: true });
  const switched = await BackupModel.updateOne(
    { _id: backup._id, ...onHost(run.from), path: backup.path },
    run.to === LOCAL_HOST_ID ? { $set: { path: toPath }, $unset: { host: 1 } } : { $set: { host: run.to, path: toPath } },
  );
  if (switched.modifiedCount === 0) {
    // Deleted or changed meanwhile: the copy is the run's own and nobody's now.
    await target.backups.remove(to).catch(() => {});
    return { state: "skipped", reason: "The backup changed while it was copied" };
  }
  return { state: "moved" };
}

async function endRun(run: IHostEmptyRun, state: "done" | "stopped" | "interrupted"): Promise<void> {
  await HostEmptyRunModel.updateOne({ _id: run._id }, { $set: { state, finishedAt: new Date() } });
  const fresh = (await HostEmptyRunModel.findById(run._id).lean<IHostEmptyRun>())!;
  const states = await itemStates(fresh);
  const count = (s: EmptyItemStateView) => states.filter((x) => x === s).length;
  await logAction(NODES_LOG_KEY, "HOST_EMPTIED", run.startedBy.toString(), {
    runId: run._id.toString(),
    from: await hostName(run.from),
    to: await hostName(run.to),
    fromId: run.from,
    toId: run.to,
    state,
    moved: count("moved"),
    failed: count("failed"),
    skipped: count("skipped"),
  }).catch((err) => console.error("[empty] Could not write the audit log:", err));
}

// ---------------------------------------------------------------------------
// The one confirmation
// ---------------------------------------------------------------------------

/**
 * Removes what the run left on the host: the copy of each moved server
 * (server-move.service), and each moved archive of a deleted server that no
 * record refers to any more. `nodes.manage` (the caller checks).
 */
export async function confirmHostEmptying(from: unknown, userId: string): Promise<EmptyRunView> {
  await connectDB();
  const source = await knownHost(from, "The host");
  const run = await HostEmptyRunModel.findOne({ from: source }).sort({ createdAt: -1, _id: -1 });
  if (!run || !["done", "stopped", "interrupted"].includes(run.state)) {
    throw new HttpError(409, "There is no ended run of this host to confirm", "EMPTY_NOT_ENDED");
  }
  if (!reachable(run.from)) {
    throw new HttpError(503, "The host cannot be reached right now", "HOST_UNREACHABLE");
  }
  const claimed = await HostEmptyRunModel.updateOne(
    { _id: run._id, state: run.state },
    { $set: { state: "confirming", driver: runs().driver, confirmedBy: userId, confirmedAt: new Date() } },
  );
  if (claimed.modifiedCount === 0) throw new HttpError(409, "The run changed meanwhile; try again", "EMPTY_NOT_ENDED");
  void driveRun(run._id.toString());
  return (await emptyRunView(source))!;
}

async function confirmRun(run: IHostEmptyRun): Promise<void> {
  const actor = (run.confirmedBy ?? run.startedBy).toString();
  for (const item of run.items) {
    if (item.kind !== "server" || !item.moveId) continue;
    const move = await ServerMoveModel.findById(item.moveId);
    if (!move) continue;
    if (move.state === "moved" || move.state === "reverted") {
      try {
        await confirmOne(move, actor);
      } catch (err) {
        console.warn(`[empty] The move ${move._id} could not be confirmed:`, publicErrorMessage(err));
        continue;
      }
    }
    // One after another: each removal ends before the next starts.
    if (move.state !== "confirmed") await driveMove(move._id.toString());
  }

  const source = hostOf(run.from);
  let removed = 0;
  let bytes = 0;
  for (const [index, item] of run.items.entries()) {
    if (item.kind !== "backup" || item.state !== "moved" || item.removed || !item.fromPath) continue;
    // Never an archive a record refers to.
    if (await BackupModel.exists({ ...onHost(run.from), path: item.fromPath })) continue;
    try {
      await source.backups.remove(placeLocation(run.from, item.fromPath));
    } catch (err) {
      if (!notThere(err)) {
        console.warn(`[empty] An archive on ${run.from} could not be removed:`, publicErrorMessage(err));
        continue;
      }
    }
    await setItem(run, index, { removed: true });
    removed++;
    bytes += item.size ?? 0;
  }
  if (removed) {
    await logAction(NODES_LOG_KEY, "SERVER_MOVE_SOURCE_DELETED", actor, {
      runId: run._id.toString(),
      host: await hostName(run.from),
      hostId: run.from,
      backups: removed,
      bytes,
    }).catch((err) => console.error("[empty] Could not write the audit log:", err));
  }
  await HostEmptyRunModel.updateOne({ _id: run._id, state: "confirming" }, { $set: { state: "confirmed" } });
}

// ---------------------------------------------------------------------------
// After a restart
// ---------------------------------------------------------------------------

/**
 * A run a restarted panel finds under way ends as "interrupted" (its moves
 * are settled by server-move.service); a confirmation under way goes on.
 */
export async function settleRuns(): Promise<void> {
  await connectDB();
  // The moves first: a run's server whose move a restart came between has failed then.
  await settleMoves();
  const s = runs();
  for (const run of await HostEmptyRunModel.find({ state: { $in: RUNNING } })) {
    const id = run._id.toString();
    if (run.driver === s.driver && s.driving.has(id)) continue;
    const taken = await HostEmptyRunModel.updateOne(
      { _id: run._id, driver: run.driver ?? null, state: run.state },
      { $set: { driver: s.driver } },
    );
    if (taken.modifiedCount === 0) continue;
    if (run.state === "confirming") {
      void driveRun(id);
      continue;
    }
    const mine = (await HostEmptyRunModel.findById(run._id))!;
    for (const [index, item] of mine.items.entries()) {
      if (item.state !== "moving") continue;
      if (item.kind === "backup") await settleBackupItem(mine, index, item);
      else await setItem(mine, index, { state: "failed", reason: "The panel restarted during the move" });
    }
    await endRun(mine, "interrupted");
  }
}

/** A backup a restart came between: moved if its record was switched, otherwise its copy is removed. */
async function settleBackupItem(run: IHostEmptyRun, index: number, item: IEmptyRunItem): Promise<void> {
  const backup = await BackupModel.findById(item.refId).lean();
  if (backup && item.toPath && hostIdOf(backup) === run.to && backup.path === item.toPath) {
    await setItem(run, index, { state: "moved" });
    return;
  }
  if (item.toPath && item.sha256 && reachable(run.to)) {
    const target = hostOf(run.to);
    const location = placeLocation(run.to, item.toPath);
    const there = await target.transfer.checksumArchive(location).catch(() => null);
    if (there && there.sha256 === item.sha256 && there.size === item.size) {
      await target.backups.remove(location).catch(() => {});
    }
  }
  await setItem(run, index, { state: "failed", reason: "The panel restarted during the move" });
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

async function hostView(id: string): Promise<MoveHostView> {
  if (id === LOCAL_HOST_ID) return { id, name: null, online: true };
  const node = await NodeModel.findById(id).select("name").lean<{ name?: string }>();
  return { id, name: node?.name ?? null, online: isOnline(id) };
}

/** A server's state in the run, as its move says it once there is one. */
async function itemStates(run: IHostEmptyRun): Promise<EmptyItemStateView[]> {
  const moveIds = run.items.filter((i) => i.moveId).map((i) => i.moveId!);
  const moves = new Map(
    (await ServerMoveModel.find({ _id: { $in: moveIds } }).select("state").lean<IServerMove[]>()).map((m) => [
      m._id.toString(),
      m.state,
    ]),
  );
  return run.items.map((item) => {
    const moveState = item.moveId ? moves.get(item.moveId.toString()) : undefined;
    if (!moveState || item.state === "waiting" || item.state === "skipped") return item.state;
    if (moveState === "moving" || moveState === "reverting") return "moving";
    if (moveState === "failed") return "failed";
    return "moved";
  });
}

/** The latest run of "empty this host" for a host; null when there was none. */
export async function emptyRunView(from: unknown): Promise<EmptyRunView | null> {
  await connectDB();
  const source = await knownHost(from, "The host");
  const run = await HostEmptyRunModel.findOne({ from: source }).sort({ createdAt: -1, _id: -1 }).lean<IHostEmptyRun>();
  if (!run) return null;
  const [fromView, toView, states] = await Promise.all([hostView(run.from), hostView(run.to), itemStates(run)]);
  const leftovers =
    states.some((s, i) => s === "moved" && run.items[i].kind === "server") ||
    run.items.some((i) => i.kind === "backup" && i.state === "moved" && !i.removed);
  return {
    id: run._id.toString(),
    state: run.state,
    from: fromView,
    to: toView,
    items: run.items.map((item, i) => ({
      kind: item.kind,
      id: item.refId.toString(),
      name: item.name,
      projectKey: item.projectKey ?? null,
      state: states[i],
      reason: item.reason ?? null,
    })),
    startedAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    canConfirm: ["done", "stopped", "interrupted"].includes(run.state) && leftovers && fromView.online,
    canStop: run.state === "running",
  };
}
