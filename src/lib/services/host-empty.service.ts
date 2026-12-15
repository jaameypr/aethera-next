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
import { HttpError, RouteNameHeldError, RouteQuotaError, badRequest, publicErrorMessage } from "@/lib/api/errors";
import { isHostError } from "@/host/errors";
import type { Host, TransferFor } from "@/host/types";
import { hostFor, isLocalHost, LOCAL_HOST_ID, onHost, placeLocation, recordPath } from "@/lib/hosts";
import { isOnline } from "@/lib/nodes/presence";
import { isOpenTo, isRemovedNode, isServersNode } from "@/lib/nodes/node.service";
import { findPortUse } from "@/lib/services/port-check.service";
import { logAction } from "@/lib/services/project.service";
import {
  archiveReferenced,
  assertGamePort,
  awaitsConfirmation,
  beginMove,
  confirmOne,
  driveMove,
  failureOf,
  leftOn,
  PORT_NEEDED,
  settleMoves,
} from "@/lib/services/server-move.service";
import { hostRouting } from "@/lib/routing/routes-sync";
import {
  assertRouteNameFree,
  ROUTE_NAME_HELD,
  ROUTE_NAME_TAKEN,
  ROUTE_QUOTA,
  ROUTES_FULL,
} from "@/lib/routing/server-routing.service";
import { archiveToCopy, passArchive, sameArchive } from "@/lib/moves/pass-through";
import type { EmptyItemStateView, EmptyRunItemView, EmptyRunView, MoveHostView } from "@/lib/moves/types";

/**
 * "Empty this host" (design 6.7): every server of a host moves to one
 * target, one after another (server-move.service does each move), and the
 * backups of deleted servers that lie on the host go with them. A server
 * that may not go there (its port is taken, its project may not use the
 * target, it is reached by name) is skipped; one that fails stays on the source; neither stops the
 * run. The run can be stopped between two servers. One confirmation at the
 * end removes what every move left on the host.
 *
 * The entry point for other parts of the panel (a panel move's preparation):
 * startHostEmptying, and its route POST /api/nodes/<id>/empty.
 */

const PANEL_WORK: TransferFor = { panelWork: true };

declare global {
  var aetheraHostEmpty:
    | {
        driver: string;
        driving: Map<string, Promise<void>>;
        /** Runs asked to be driven while being driven: looked at again once that ends. */
        again: Set<string>;
      }
    | undefined;
}

function runs() {
  const s = (globalThis.aetheraHostEmpty ??= { driver: randomUUID(), driving: new Map(), again: new Set() });
  // A process that had the older shape of this (a reload in development).
  s.again ??= new Set();
  return s;
}

/** For tests: as after a restart of the panel. */
export function forgetRunDriver(): void {
  runs().driver = randomUUID();
  runs().driving.clear();
  runs().again.clear();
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

/** "local" or the id of a servers node that is not revoked (a CloudNet node has no servers). */
async function knownHost(value: unknown, what: string): Promise<string> {
  if (value === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{24}$/.test(value) ||
    (await isRemovedNode(value)) ||
    !(await isServersNode(value))
  ) {
    throw badRequest(`${what} is not a host`);
  }
  return value;
}

const RUNNING = ["running", "stopping", "confirming"] as const;
const ENDED = ["done", "stopped", "interrupted"] as const;

/** What happened to an item, with the code its page translates. */
interface Outcome {
  state: EmptyItemState;
  reason?: string;
  reasonCode?: string;
  reasonParams?: Record<string, string | number> | null;
  moveId?: mongoose.Types.ObjectId;
}

function outcome(
  state: EmptyItemState,
  reasonCode: string,
  reason: string,
  reasonParams?: Record<string, string | number> | null,
): Outcome {
  return { state, reasonCode, reason, ...(reasonParams ? { reasonParams } : {}) };
}

/** A time as a run's reason names it: in UTC, to the minute ("2026-12-15 12:00 UTC"). */
function utcText(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Whether something a run moved still waits for its confirmation. */
async function hasLeftovers(run: Pick<IHostEmptyRun, "items" | "from">): Promise<boolean> {
  if (run.items.some((i) => i.kind === "backup" && i.state === "moved" && !i.removed)) return true;
  const moveIds = run.items.filter((i) => i.kind === "server" && i.moveId).map((i) => i.moveId!);
  if (!moveIds.length) return false;
  const moves = await ServerMoveModel.find({ _id: { $in: moveIds } })
    .select("state asideOnTarget")
    .lean<Pick<IServerMove, "state" | "asideOnTarget">[]>();
  return moves.some((m) => awaitsConfirmation(m) || m.state === "confirming");
}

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
  // The one confirmation of an earlier run comes first: the page knows the latest run only.
  for (const earlier of await HostEmptyRunModel.find({ from: source, state: { $in: ENDED } }).lean<IHostEmptyRun[]>()) {
    if (await hasLeftovers(earlier)) {
      throw new HttpError(
        409,
        "An earlier run of this host waits for its confirmation: confirm it first",
        "EMPTY_UNCONFIRMED",
      );
    }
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
  if (running) {
    // It may be past its last look at the run: ending it ("done" is written
    // before the audit entry), which a confirmation can follow at once. It
    // looks at the run again once it is through.
    s.again.add(runId);
    return running;
  }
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
      let result: Outcome;
      try {
        result =
          item.kind === "server"
            ? await moveServerItem(run, item, (moveId) => setItem(run, index, { moveId }))
            : await moveBackupItem(run, index, item);
      } catch (err) {
        const failure = failureOf(err);
        result = outcome("failed", failure.errorCode, failure.error, failure.errorParams);
      }
      await setItem(run, index, {
        state: result.state,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
        ...(result.reasonParams ? { reasonParams: result.reasonParams } : {}),
        ...(result.moveId ? { moveId: result.moveId } : {}),
      });
    }
  })()
    .catch((err) => console.error(`[empty] Run ${runId} failed:`, err))
    .finally(() => {
      if (s.driving.get(runId) !== work) return;
      s.driving.delete(runId);
      if (s.again.delete(runId)) void driveRun(runId);
    });
  s.driving.set(runId, work);
  return work;
}

/** Refusals that skip a server (it is moved by hand), rather than fail it. */
const SKIPPING = new Set([
  "PORT_IN_USE",
  "IDENTIFIER_TAKEN",
  "NODE_NOT_OPEN",
  "MOVE_PENDING",
  "SERVER_BUSY",
  "BACKUP_RUNNING",
  ROUTE_NAME_TAKEN,
  ROUTE_NAME_HELD,
  ROUTE_QUOTA,
  ROUTES_FULL,
  PORT_NEEDED,
  "ROUTING_NEEDS_UPDATE",
]);
/** Refusals of a move that the page tells by their code. */
const REFUSALS = new Set([...SKIPPING, "HOST_UNREACHABLE"]);

async function moveServerItem(
  run: IHostEmptyRun,
  item: IEmptyRunItem,
  started: (moveId: mongoose.Types.ObjectId) => Promise<void>,
): Promise<Outcome> {
  const server = await ServerModel.findById(item.refId).lean<IServer>();
  if (!server) return outcome("skipped", "SERVER_DELETED", "The server was deleted");
  if (hostIdOf(server) !== run.from) {
    return outcome("skipped", "NOT_ON_HOST", "The server is not on this host any more");
  }
  if (run.to !== LOCAL_HOST_ID) {
    const node = await NodeModel.findById(run.to).select("allowedProjects").lean<INode>();
    if (!node || !isOpenTo(node, server.projectKey)) {
      return outcome("skipped", "NODE_NOT_OPEN", "Its project may not use the target");
    }
  }
  // Reached by name: it keeps its own name on a target that routes, as a
  // server of its own port keeps its port; a taken one is skipped alike. A
  // target that does not route needs a port for it, which the run does not pick.
  const name = server.route?.name;
  if (name && (await hostRouting(run.to)) !== "on") {
    return outcome("skipped", PORT_NEEDED, "The target does not reach servers by name: it needs a port there");
  }
  if (name) {
    try {
      await assertRouteNameFree(run.to, name, server._id.toString(), server.projectKey);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === ROUTE_NAME_TAKEN) {
        return outcome("skipped", ROUTE_NAME_TAKEN, `The name ${name} is another server's on the target`, { name });
      }
      if (err instanceof RouteNameHeldError) {
        return outcome("skipped", ROUTE_NAME_HELD, publicErrorMessage(err), { name, until: utcText(err.until) });
      }
      throw err;
    }
  }
  if (!reachable(run.to)) return outcome("failed", "TARGET_UNREACHABLE", "The target cannot be reached");
  if (!reachable(run.from)) return outcome("failed", "SOURCE_UNREACHABLE", "This host cannot be reached");
  // Its game port only when players reach it by one there.
  const ports = [name ? undefined : server.port, server.rconPort].filter((p): p is number => typeof p === "number");
  const use = await findPortUse({ ports, host: run.to, exceptServerId: server._id.toString() });
  if (use) {
    return outcome("skipped", "PORT_IN_USE", `Port ${use.port} is taken on the target`, {
      port: use.port,
      ...(await portOffer(server, run.to, use.port)),
    });
  }

  let begun;
  try {
    begun = await beginMove(server._id.toString(), run.to, run.startedBy.toString(), {
      runId: run._id,
      ...(name ? { route: { name } } : {}),
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    return outcome(
      code && SKIPPING.has(code) ? "skipped" : "failed",
      code && REFUSALS.has(code) ? code : "MOVE_FAILED",
      publicErrorMessage(err, "The move failed"),
      code === ROUTE_NAME_TAKEN && name
        ? { name }
        : err instanceof RouteNameHeldError && name
          ? { name, until: utcText(err.until) }
          : err instanceof RouteQuotaError
            ? { limit: err.limit }
            : null,
    );
  }
  await started(begun.move._id);
  await begun.done;
  const move = await ServerMoveModel.findById(begun.move._id).lean<IServerMove>();
  if (move?.state === "moved") return { state: "moved", moveId: begun.move._id };
  return {
    ...outcome("failed", move?.errorCode ?? "MOVE_FAILED", move?.error ?? "The move failed", move?.errorParams ?? null),
    moveId: begun.move._id,
  };
}

/** How many ports above its own are tried for a free one to offer. */
const FREE_PORT_TRIES = 40;
/** How long the run looks for one, per server: it waits meanwhile, and the admin may pick one anyway. */
const FREE_PORT_MS = 2_000;

/** What `ask` answers, or TIMED_OUT once `until` (a time) has passed. */
const TIMED_OUT = Symbol("timed out");
async function by<T>(ask: Promise<T>, until: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, until - Date.now()));
  });
  try {
    return await Promise.race([ask, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * For a server skipped as a port of it is taken on the target: whether
 * another game port helps (it is its game port, and its RCON port is free
 * there), and a free one to offer, the first above its own (asked as the
 * page asks: the move checks it in full). Asked for a short while only; what
 * could not be asked offers none, and leaves the admin to pick one.
 */
async function portOffer(
  server: IServer,
  to: string,
  taken: number,
): Promise<{ kind: "game"; free?: number } | { kind: "rcon" }> {
  if (taken !== server.port) return { kind: "rcon" };
  const until = Date.now() + FREE_PORT_MS;
  const except = server._id.toString();
  if (typeof server.rconPort === "number") {
    const rcon = await by(
      findPortUse({ ports: [server.rconPort], host: to, exceptServerId: except, quick: true }).catch(() => TIMED_OUT),
      until,
    );
    // Not known whether its RCON port is free: another game port may help, the move checks it.
    if (rcon === TIMED_OUT) return { kind: "game" };
    if (rcon) return { kind: "rcon" };
  }
  for (let port = server.port + 1, tried = 0; port <= 65535 && tried < FREE_PORT_TRIES; port++, tried++) {
    if (port === server.rconPort) continue;
    const use = await by(findPortUse({ ports: [port], host: to, exceptServerId: except, quick: true }).catch(() => ({})), until);
    if (use === TIMED_OUT) break;
    if (!use) return { kind: "game", free: port };
  }
  return { kind: "game" };
}

/**
 * Why a server a run skipped for its port cannot be moved with one the admin
 * picks now, as the run checks its servers (moveServerItem); null when it can.
 */
function pickRefused(
  run: Pick<IHostEmptyRun, "from" | "to">,
  server: Pick<IServer, "host" | "projectKey" | "route"> | null,
  target: Pick<INode, "allowedProjects"> | null,
): HttpError | null {
  if (!server) return new HttpError(409, "The server was deleted", "EMPTY_NO_PORT_ITEM");
  if (hostIdOf(server) !== run.from) return new HttpError(409, "The server is not on this host any more", "NOT_ON_HOST");
  if (run.to !== LOCAL_HOST_ID && (!target || !isOpenTo(target, server.projectKey))) {
    return new HttpError(403, "Its project may not use the target", "NODE_NOT_OPEN");
  }
  // Reached by name since: a port of its own is not what it needs.
  if (server.route?.name) {
    return new HttpError(409, "The server is reached by name now; it needs no port of its own", "EMPTY_NO_PORT_ITEM");
  }
  return null;
}

/** The run's target as pickRefused asks for it: a node's record, or none for the panel's machine. */
async function pickTarget(run: Pick<IHostEmptyRun, "to">): Promise<Pick<INode, "allowedProjects"> | null> {
  if (run.to === LOCAL_HOST_ID) return null;
  return NodeModel.findById(run.to).select("allowedProjects").lean<INode>();
}

/**
 * After the run ended: a server it skipped as its game port is taken on the
 * target moves there with another one (#69), as part of the run (the one
 * confirmation covers it). The move checks the port in full; what refuses it
 * leaves the server skipped, with why.
 */
export async function moveSkippedWithPort(
  from: unknown,
  serverId: unknown,
  port: unknown,
  userId: string,
): Promise<EmptyRunView> {
  await connectDB();
  const source = await knownHost(from, "The host");
  if (typeof serverId !== "string" || !mongoose.isValidObjectId(serverId)) throw badRequest("serverId is required");
  if (port === undefined) throw badRequest("port is required");
  assertGamePort(port);
  const run = await HostEmptyRunModel.findOne({ from: source }).sort({ createdAt: -1, _id: -1 });
  if (!run || !(ENDED as readonly string[]).includes(run.state)) {
    throw new HttpError(409, "Only a server of a run that has ended is moved with another port", "EMPTY_NOT_ENDED");
  }
  const index = run.items.findIndex(
    (item) =>
      item.kind === "server" &&
      item.refId.toString() === serverId &&
      item.state === "skipped" &&
      item.reasonCode === "PORT_IN_USE" &&
      item.reasonParams?.kind === "game",
  );
  if (index < 0) {
    throw new HttpError(409, "The run skipped no server for its game port with this id", "EMPTY_NO_PORT_ITEM");
  }
  // As the run checked it: still on the host, a target open to its project, a port its way in.
  const server = await ServerModel.findById(serverId).select("host projectKey route").lean<IServer>();
  const refused = pickRefused(run, server, await pickTarget(run));
  if (refused) throw refused;
  const at = `items.${index}`;
  const refId = run.items[index].refId;
  const write = (set: Record<string, unknown>, unset: Record<string, 1> = {}) =>
    HostEmptyRunModel.updateOne(
      { _id: run._id, [`${at}.refId`]: refId },
      {
        $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`${at}.${k}`, v])),
        ...(Object.keys(unset).length
          ? { $unset: Object.fromEntries(Object.keys(unset).map((k) => [`${at}.${k}`, 1])) }
          : {}),
      },
    );
  // The move's mark on the server is what lets only one of two that ask at
  // once move it (MOVE_PENDING); a refusal leaves it skipped, as it was.
  const begun = await beginMove(serverId, run.to, userId, { runId: run._id, port });
  const moveId = begun.move._id;
  // The item follows its move from here (itemStates); written once the move is.
  await write({ state: "moving", moveId }, { reason: 1, reasonCode: 1, reasonParams: 1 });
  void begun.done
    .then(async () => {
      const move = await ServerMoveModel.findById(moveId).lean<IServerMove>();
      if (move?.state === "moved") return write({ state: "moved" });
      return write({
        state: "failed",
        reason: move?.error ?? "The move failed",
        reasonCode: move?.errorCode ?? "MOVE_FAILED",
        ...(move?.errorParams ? { reasonParams: move.errorParams } : {}),
      });
    })
    .catch((err) => console.error(`[empty] Run ${run._id}: the move with another port failed:`, err));
  return (await emptyRunView(source))!;
}

/** A backup of a deleted server: copied, compared by checksum, its record switched. */
async function moveBackupItem(
  run: IHostEmptyRun,
  index: number,
  item: IEmptyRunItem,
): Promise<Outcome> {
  const backup = await BackupModel.findById(item.refId).lean();
  if (!backup) return outcome("skipped", "BACKUP_DELETED", "The backup was deleted");
  if (hostIdOf(backup) !== run.from) {
    return outcome("skipped", "BACKUP_NOT_ON_HOST", "The backup is not on this host any more");
  }
  if (!reachable(run.to)) return outcome("failed", "TARGET_UNREACHABLE", "The target cannot be reached");
  if (!reachable(run.from)) return outcome("failed", "SOURCE_UNREACHABLE", "This host cannot be reached");
  let from: string;
  try {
    from = placeLocation(run.from, backup.path);
  } catch {
    return outcome("skipped", "BACKUP_OUTSIDE", "Its file is not in the backup folder");
  }
  const to = `${backup.serverId.toString()}/${path.posix.basename(from)}`;
  const toPath = recordPath(run.to, to);
  const source = hostOf(run.from);
  const target = hostOf(run.to);

  // The source's sum, which the copy (as it passes and on the target) must
  // match, is the checksum written down when the backup was made, if any.
  const sum = archiveToCopy(await source.transfer.checksumArchive(from), backup.sha256);
  if (!sum) {
    return outcome(
      "failed",
      "BACKUP_CHECKSUM_DIFFERS",
      "The backup on this host is not the one that was made: its checksum differs",
      { name: path.posix.basename(from) },
    );
  }
  await setItem(run, index, { fromPath: backup.path, toPath, size: sum.size, sha256: sum.sha256 });
  const opened = await source.backups.open(from, PANEL_WORK);
  // Hashed as it passes: the target's checksum alone is not taken on its word.
  const passing = passArchive(opened.stream);
  try {
    await target.backups.receive(to, passing.stream, { size: opened.size, by: PANEL_WORK });
  } catch (err) {
    await passing.stop();
    throw err;
  }
  if (!sameArchive(passing.seen(), sum) || !sameArchive(await target.transfer.checksumArchive(to), sum)) {
    await target.backups.remove(to).catch(() => {});
    return outcome("failed", "BACKUP_VERIFY_FAILED", "The copy on the target is not the same as the source", {
      name: path.posix.basename(from),
    });
  }
  await setItem(run, index, { copied: true });
  const switched = await BackupModel.updateOne(
    { _id: backup._id, ...onHost(run.from), path: backup.path },
    run.to === LOCAL_HOST_ID ? { $set: { path: toPath }, $unset: { host: 1 } } : { $set: { host: run.to, path: toPath } },
  );
  if (switched.modifiedCount === 0) {
    // Deleted or changed meanwhile: the copy is the run's own and nobody's now.
    await target.backups.remove(to).catch(() => {});
    return outcome("skipped", "BACKUP_CHANGED", "The backup changed while it was copied");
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
 * Removes what the run left: the copy of each moved server (server-move.service;
 * on this host, or on the target for one that went back), and each moved
 * archive of a deleted server that no record refers to any more.
 * `nodes.manage` (the caller checks). What cannot be confirmed now (a cleanup
 * that waits, a host away) is listed on its item, and the run can be
 * confirmed again.
 */
export async function confirmHostEmptying(from: unknown, userId: string): Promise<EmptyRunView> {
  await connectDB();
  const source = await knownHost(from, "The host");
  const run = await HostEmptyRunModel.findOne({ from: source }).sort({ createdAt: -1, _id: -1 });
  if (!run || !(ENDED as readonly string[]).includes(run.state)) {
    throw new HttpError(409, "There is no ended run of this host to confirm", "EMPTY_NOT_ENDED");
  }
  // A server it skipped that moves now with another port: confirmed once it has ended.
  if ((await itemStates(run)).includes("moving")) {
    throw new HttpError(409, "A server of the run moves now; confirm once it has ended", "EMPTY_ITEM_MOVING");
  }
  const claimed = await HostEmptyRunModel.updateOne(
    { _id: run._id, state: run.state },
    {
      $set: {
        state: "confirming",
        endedAs: run.state,
        driver: runs().driver,
        confirmedBy: userId,
        confirmedAt: new Date(),
      },
    },
  );
  if (claimed.modifiedCount === 0) throw new HttpError(409, "The run changed meanwhile; try again", "EMPTY_NOT_ENDED");
  void driveRun(run._id.toString());
  return (await emptyRunView(source))!;
}

async function confirmRun(run: IHostEmptyRun): Promise<void> {
  const actor = (run.confirmedBy ?? run.startedBy).toString();
  let blocked = 0;
  const block = async (index: number, code: "CLEANUP_PENDING" | "HOST_UNREACHABLE" | "CONFIRM_FAILED", detail?: string) => {
    blocked++;
    await setItem(run, index, { confirmBlocked: { code, ...(detail ? { detail } : {}) } });
  };
  const unblock = async (index: number) => {
    if (run.items[index].confirmBlocked) {
      await HostEmptyRunModel.updateOne({ _id: run._id }, { $unset: { [`items.${index}.confirmBlocked`]: 1 } });
    }
  };

  for (const [index, item] of run.items.entries()) {
    if (item.kind !== "server" || !item.moveId) continue;
    const move = await ServerMoveModel.findById(item.moveId);
    if (!move) continue;
    if (awaitsConfirmation(move)) {
      try {
        await confirmOne(move, actor);
      } catch (err) {
        const code = (err as { code?: string }).code;
        await block(
          index,
          code === "HOST_UNREACHABLE" ? "HOST_UNREACHABLE" : move.pending.length ? "CLEANUP_PENDING" : "CONFIRM_FAILED",
          publicErrorMessage(err, "The move could not be confirmed"),
        );
        continue;
      }
    } else if (move.state !== "confirming") {
      await unblock(index);
      continue;
    }
    // One after another: each removal ends before the next starts.
    await driveMove(move._id.toString());
    const after = await ServerMoveModel.findById(move._id).select("state error").lean<Pick<IServerMove, "state" | "error">>();
    if (after?.state === "confirmed") await unblock(index);
    else await block(index, "CONFIRM_FAILED", after?.error);
  }

  const source = hostOf(run.from);
  const revoked = await isRemovedNode(run.from).catch(() => false);
  let removed = 0;
  let bytes = 0;
  for (const [index, item] of run.items.entries()) {
    if (item.kind !== "backup" || item.state !== "moved" || item.removed || !item.fromPath) continue;
    // Never an archive a record refers to: it is no longer the run's to remove.
    if (revoked || (await archiveReferenced(run.from, item.fromPath))) {
      await setItem(run, index, { removed: true });
      await unblock(index);
      continue;
    }
    if (!reachable(run.from)) {
      await block(index, "HOST_UNREACHABLE");
      continue;
    }
    try {
      await source.backups.remove(placeLocation(run.from, item.fromPath));
    } catch (err) {
      if (!notThere(err)) {
        await block(index, "CONFIRM_FAILED", publicErrorMessage(err));
        continue;
      }
    }
    await setItem(run, index, { removed: true });
    await unblock(index);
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
  // What could not be confirmed now keeps the run open for another confirmation.
  await HostEmptyRunModel.updateOne(
    { _id: run._id, state: "confirming" },
    { $set: { state: blocked ? (run.endedAs ?? "done") : "confirmed" } },
  );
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
      else await setItem(mine, index, restarted());
    }
    await endRun(mine, "interrupted");
  }
}

function restarted(): Partial<IEmptyRunItem> {
  return { state: "failed", reason: "The panel restarted during the move", reasonCode: "PANEL_RESTARTED" };
}

/** A backup a restart came between: moved if its record was switched, otherwise its copy is removed. */
async function settleBackupItem(run: IHostEmptyRun, index: number, item: IEmptyRunItem): Promise<void> {
  const backup = await BackupModel.findById(item.refId).lean();
  if (backup && item.toPath && hostIdOf(backup) === run.to && backup.path === item.toPath) {
    await setItem(run, index, { state: "moved" });
    return;
  }
  // Only the run's own copy goes: never an archive a record refers to.
  if (item.toPath && item.sha256 && reachable(run.to) && !(await archiveReferenced(run.to, item.toPath))) {
    const target = hostOf(run.to);
    const location = placeLocation(run.to, item.toPath);
    const there = await target.transfer.checksumArchive(location).catch(() => null);
    if (there && there.sha256 === item.sha256 && there.size === item.size) {
      await target.backups.remove(location).catch(() => {});
    }
  }
  await setItem(run, index, restarted());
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
  // Servers it skipped for their game port: whether one may be picked for them now (pickRefused).
  const portSkips = run.items.filter(
    (item) => item.kind === "server" && item.reasonCode === "PORT_IN_USE" && item.reasonParams?.kind === "game",
  );
  const pickable = new Set<string>();
  if (portSkips.length && (ENDED as readonly string[]).includes(run.state)) {
    const target = await pickTarget(run);
    const servers = await ServerModel.find({ _id: { $in: portSkips.map((item) => item.refId) } })
      .select("host projectKey route")
      .lean<IServer[]>();
    for (const server of servers) if (!pickRefused(run, server, target)) pickable.add(server._id.toString());
  }
  const moveIds = run.items.filter((i) => i.moveId).map((i) => i.moveId!);
  const moves = new Map(
    (
      await ServerMoveModel.find({ _id: { $in: moveIds } })
        .select("state asideOnTarget from to")
        .lean<IServerMove[]>()
    ).map((m) => [m._id.toString(), m]),
  );
  const leftOf = (item: IEmptyRunItem): EmptyRunItemView["left"] => {
    if (item.kind === "backup") return item.state === "moved" && !item.removed ? "source" : null;
    const move = item.moveId ? moves.get(item.moveId.toString()) : undefined;
    if (!move || !(awaitsConfirmation(move) || move.state === "confirming")) return null;
    return leftOn(move) === move.from ? "source" : "target";
  };
  const lefts = run.items.map(leftOf);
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
      reasonCode: item.reasonCode ?? (item.reason ? "MOVE_FAILED" : null),
      reasonParams: item.reasonParams ?? null,
      left: lefts[i],
      confirmBlocked: item.confirmBlocked
        ? { code: item.confirmBlocked.code, detail: item.confirmBlocked.detail ?? null }
        : null,
      canPickPort:
        (ENDED as readonly string[]).includes(run.state) &&
        item.kind === "server" &&
        states[i] === "skipped" &&
        item.reasonCode === "PORT_IN_USE" &&
        item.reasonParams?.kind === "game" &&
        pickable.has(item.refId.toString()),
    })),
    startedAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    canConfirm:
      (ENDED as readonly string[]).includes(run.state) && lefts.some((l) => l !== null) && !states.includes("moving"),
    canStop: run.state === "running",
  };
}
