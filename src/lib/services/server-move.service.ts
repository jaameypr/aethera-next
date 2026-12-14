import "server-only";

import { randomUUID } from "node:crypto";
import path from "node:path";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { BackupModel } from "@/lib/db/models/backup";
import { HostEmptyRunModel } from "@/lib/db/models/host-empty-run";
import { NodeModel } from "@/lib/db/models/node";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import {
  MOVES_IN_FLIGHT,
  MOVES_PER_NODE,
  ServerMoveModel,
  type IMoveBackup,
  type IServerMove,
  type MoveCleanup,
  type MoveStep,
} from "@/lib/db/models/server-move";
import { HttpError, badRequest, notFound, publicErrorMessage, routingNeedsUpdate } from "@/lib/api/errors";
import { HostError, isHostError } from "@/host/errors";
import { saysMarkLost } from "@/host/rules/move-mark";
import { ROUTER_PORT } from "@/host/rules/routing";
import type { FolderListing, Host, ServerRef, TransferFor } from "@/host/types";
import {
  getLocalHost,
  hostFor,
  isLocalHost,
  LOCAL_HOST_ID,
  onHost,
  placeLocation,
  recordPath,
} from "@/lib/hosts";
import { isOnline, onNodeConnected } from "@/lib/nodes/presence";
import { isRemovedNode, placementFor } from "@/lib/nodes/node.service";
import { syncAutonomy } from "@/lib/nodes/alone";
import { assertPortsFree } from "@/lib/services/port-check.service";
import {
  isPortKeyTaken,
  keyedAs,
  markKeys,
  portTakenRefusal,
  settleKeys,
  unmark,
} from "@/lib/services/port-reservations";
import {
  assertMoveNamesFree,
  folderKeyOf,
  isFolderKeyTaken,
  withServerNamesLock,
} from "@/lib/services/server-folders.service";
import { resolveProjectRole, assertProjectAdmin } from "@/lib/services/project-access";
import { checkPermission } from "@/lib/services/permission-check";
import { logAction } from "@/lib/services/project.service";
import { startForMove, stopForMove } from "@/lib/services/server.service";
import { writesSettled } from "@/lib/services/server-move-gate";
import { syncServerStatus } from "@/lib/docker/status-sync";
import { assertNoAutopauseWhenHardened } from "@/lib/servers/hardening";
import { archiveToCopy, passArchive, passFolder, sameArchive } from "@/lib/moves/pass-through";
import type { MoveAddressView, MoveHostView, MovePreview, MoveView } from "@/lib/moves/types";
import { serverAddress } from "@/lib/routing/address";
import { hostRouting, playersDomainOf, speaksRouting } from "@/lib/routing/routes-sync";
import {
  assertHostRoutes,
  assertRouteQuota,
  assertRouteRoom,
  holdRouteName,
  hostAddressOf,
  isRouteNameFree,
  parseRouteName,
  routeKeyOf,
  syncAfterChange,
} from "@/lib/routing/server-routing.service";

/**
 * Moving a server to another host (design 6.7).
 *
 * The ten steps run from a record (ServerMove) that is written before each
 * step, so a restart of the panel finds where a move was:
 *
 *   1. the server is marked (server-move-gate refuses the user's actions)
 *   2. a running server is stopped the normal way, and that it ran is kept
 *   3. the source lists the folder with sizes and checksums
 *   4. it is sent through the panel into a folder of the move on the target
 *   5. the target lists what it got; any difference fails the move
 *   6. the same for each backup archive on the source
 *   7. the record is switched: the server's host (the one write the rest
 *      depends on), then each backup's host and path, rolled forward from
 *      the move's record if the panel stops in between (no transactions on
 *      a single MongoDB)
 *   8. the folder is put in place on the target; the source's container went
 *      with the stop; the source's folder and archives stay
 *   9. a server that ran is started on the target and must report running;
 *      if it does not, it goes back to the source and is started there
 *  10. only a user's confirmation removes what is left on the source
 *
 * Nothing on the source is removed before step 10. The source's folder is
 * set aside (".aethera-left-<move id>") once the server runs on the target,
 * and only that folder, and archives no record refers to, are removed on a
 * confirmation. Before it is listed, the folder gets the move's marker
 * (".aethera-move"), which goes with the copy: a host sets a folder aside
 * only when it carries the marker of that move, so a cleanup that waited
 * for a host never acts on a folder that became another server's.
 *
 * A move waits for its turn first (at most MOVES_PER_NODE per node copy at
 * a time), with the server still running. Past the switch it never goes
 * back for a host that is away: it waits until the host is back. Going back
 * after the folder was put in place sets the target's folder aside too, for
 * the same confirmation.
 */

// ---------------------------------------------------------------------------
// Timing and state of this process
// ---------------------------------------------------------------------------

export const moveTiming = {
  /** How long a server may take to report running on the target. */
  startTimeoutMs: Number(process.env.AETHERA_MOVE_START_TIMEOUT_MS) || 10 * 60_000,
  startPollMs: 2_000,
  /** How often what waits for a host is tried again while one is away. */
  retryMs: 60_000,
  /** How often a move that waits for its turn looks again. */
  queuePollMs: 1_000,
  /** How long a move waits for changes to the server's files that began before its mark. */
  writesWaitMs: 10 * 60_000,
};

/** What a Minecraft server logs once it is up. */
const READY_LINE = /\bDone \(\d+(?:[.,]\d+)?s\)!/;
const LOG_LINES_KEPT = 30;
export const WARN_SECONDS_MAX = 300;

const ACTIVE = ["moving", "reverting", "confirming"] as const;
/** Before the switch: a failure leaves the server where it was. */
const PRE_SWITCH: readonly MoveStep[] = ["queued", "marked", "stopping", "listing", "copying", "verifying", "backups"];
/** Steps in which a move holds a slot on its nodes (MOVES_PER_NODE). */
const HOLDS_SLOT: readonly MoveStep[] = ["marked", "stopping", "listing", "copying", "verifying", "backups"];
/** Cleanups that keep the server marked: it must not be started meanwhile. */
const HOLDS_MARK: readonly MoveCleanup[] = ["restartOnSource", "removeTargetContainer", "restoreAsideOnSource"];

const PANEL_WORK: TransferFor = { panelWork: true };

declare global {
  var aetheraMoves:
    | {
        driver: string;
        driving: Map<string, Promise<void>>;
        watching: boolean;
        timer: ReturnType<typeof setTimeout> | null;
        settling: Promise<boolean> | null;
        /** The pass asked for while one runs: it starts once that one has ended. */
        settleNext?: Promise<boolean> | null;
        /** Who takes a slot next is decided one move at a time. */
        slots: Promise<unknown>;
      }
    | undefined;
}

function moves() {
  return (globalThis.aetheraMoves ??= {
    driver: randomUUID(),
    driving: new Map(),
    watching: false,
    timer: null,
    settling: null,
    settleNext: null,
    slots: Promise.resolve(),
  });
}

/** For tests: until the move this process drives now has stopped (at once if none). */
export function movesDriven(moveId: string): Promise<void> {
  return moves().driving.get(moveId) ?? Promise.resolve();
}

/** For tests: as after a restart of the panel, the moves this process drove are another's. */
export function forgetMoveDriver(): void {
  const s = moves();
  s.driver = randomUUID();
  s.driving.clear();
}

/** Another process took the move over: this one stops driving it, silently. */
class Abandoned extends Error {}

/** Why a move failed, in words for its page (not a fault of the panel's code). */
export const MOVE_FAILED = "MOVE_FAILED";

/** Why a move failed: a code the page translates, with what it needs. */
class MoveError extends HttpError {
  constructor(
    statusCode: number,
    message: string,
    code: string,
    readonly params?: Record<string, string | number>,
  ) {
    super(statusCode, message, code);
  }
}

function moveFailure(message: string, code = MOVE_FAILED, params?: Record<string, string | number>): MoveError {
  return new MoveError(409, message, code, params);
}

/** A start on the target that did not come up, with what it logged. */
class StartFailed extends MoveError {
  constructor(
    message: string,
    readonly lines: string[] = [],
    code: "MOVE_START_FAILED" | "MOVE_NOT_READY" = "MOVE_START_FAILED",
  ) {
    super(409, message, code);
  }
}

/** How a host says a folder does not carry the move's marker (host/local/transfer). */
export const NOT_THE_MOVES_FOLDER_TEXT = "The folder is not this move's";

/** The codes a move's failure is told by (MoveView.errorCode). */
const MOVE_CODES = new Set([
  "PANEL_RESTARTED",
  "SERVER_GONE",
  "MOVE_UNCOPYABLE",
  "NOT_ENOUGH_DISK",
  "MOVE_VERIFY_FAILED",
  "MOVE_FOREIGN_OWNER",
  "BACKUP_VERIFY_FAILED",
  "BACKUP_CHECKSUM_DIFFERS",
  "BACKUP_RUNNING",
  "MOVE_START_FAILED",
  "MOVE_NOT_READY",
  "MOVE_MARK_LOST",
  "MOVE_MARK_MISSING",
  "MOVE_SWITCH_FAILED",
  "HOST_UNREACHABLE",
  "TARGET_REVOKED",
  "NOT_THE_MOVES_FOLDER",
  "MOVE_GIVEN_UP",
  "REVERT_NOT_STARTED",
  "MOVE_HOST_ERROR",
  MOVE_FAILED,
]);

export interface MoveFailure {
  /** In English, as the host or the panel said it. */
  error: string;
  errorCode: string;
  errorParams: Record<string, string | number> | null;
}

/** What a failure is called on the move's page. */
export function failureOf(err: unknown): MoveFailure {
  const error = messageOf(err);
  if (err instanceof MoveError) return { error, errorCode: err.code ?? MOVE_FAILED, errorParams: err.params ?? null };
  if (err instanceof HttpError && err.code && MOVE_CODES.has(err.code)) {
    return { error, errorCode: err.code, errorParams: null };
  }
  if (isHostError(err)) {
    if (err.code === "HOST_UNREACHABLE") return { error, errorCode: "HOST_UNREACHABLE", errorParams: null };
    if (err.code === "REFUSED" && err.message.startsWith(NOT_THE_MOVES_FOLDER_TEXT)) {
      return { error, errorCode: "NOT_THE_MOVES_FOLDER", errorParams: null };
    }
    return { error, errorCode: "MOVE_HOST_ERROR", errorParams: null };
  }
  return { error, errorCode: MOVE_FAILED, errorParams: null };
}

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

function hostOf(id: string): Host {
  return hostFor(id === LOCAL_HOST_ID ? null : { host: id });
}

function reachable(id: string): boolean {
  return id === LOCAL_HOST_ID || isOnline(id);
}

function hostIdOf(record: { host?: string | null }): string {
  return isLocalHost(record) ? LOCAL_HOST_ID : (record.host as string);
}

/** A node that was revoked: it holds nothing of the panel's any more. */
async function hostRevoked(id: string): Promise<boolean> {
  return id !== LOCAL_HOST_ID && (await isRemovedNode(id));
}

function assertReachable(id: string): void {
  if (!reachable(id)) throw new HostError("HOST_UNREACHABLE", "The host cannot be reached right now");
}

/** The server's folder on the target: always named the new way. */
function targetFolder(move: Pick<IServerMove, "projectKey" | "identifier">): string {
  return `${move.projectKey}-${move.identifier}`;
}

/**
 * Whether a backup record refers to an archive on a host, as its place or
 * as one of its copies: such an archive is never removed.
 */
export async function archiveReferenced(hostId: string, recordPath: string): Promise<boolean> {
  const local = hostId === LOCAL_HOST_ID;
  return !!(await BackupModel.exists({
    $or: [
      { ...onHost(hostId), path: recordPath },
      { copies: { $elemMatch: { host: local ? { $in: [null, LOCAL_HOST_ID] } : hostId, path: recordPath } } },
    ],
  }));
}

/** The update that puts a record (server or backup) on a host. */
function toHost(id: string, more: { set?: Record<string, unknown>; unset?: Record<string, 1> } = {}) {
  const set = { ...(id === LOCAL_HOST_ID ? {} : { host: id }), ...more.set };
  const unset = { ...(id === LOCAL_HOST_ID ? { host: 1 as const } : {}), ...more.unset };
  return {
    ...(Object.keys(set).length ? { $set: set } : {}),
    ...(Object.keys(unset).length ? { $unset: unset } : {}),
  };
}

/**
 * Puts the server's record (as `filter` finds it) on a host, with the folder
 * key it has there. Should another server's record hold that key (the two
 * shared the name before keys existed), the record goes there without one
 * rather than not at all: a move, or going back, never fails on it, and the
 * panel's start lists such pairs.
 */
async function serverToHost(
  filter: Record<string, unknown>,
  id: string,
  move: Pick<IServerMove, "projectKey" | "identifier">,
  more: { set?: Record<string, unknown>; unset?: Record<string, 1> } = {},
) {
  const folderKey = folderKeyOf({ projectKey: move.projectKey, identifier: move.identifier, host: id });
  try {
    return await ServerModel.updateOne(filter, toHost(id, { ...more, set: { ...more.set, folderKey } }));
  } catch (err) {
    if (!isFolderKeyTaken(err)) throw err;
    console.warn(`[move] The folder key ${folderKey} is another server's: the server is put there without one`);
    return ServerModel.updateOne(filter, toHost(id, { ...more, unset: { ...more.unset, folderKey: 1 } }));
  }
}

/** A change to a server's record beside its host and folder key (serverToHost). */
interface RecordChange {
  set: Record<string, unknown>;
  unset: Record<string, 1>;
}

/**
 * The record's route under `name`: only the name changes on a record that is
 * reached by name now (what its next start settles stays), a new route on one
 * that is not.
 */
function routeNamed(current: Pick<IServer, "route"> | null, name: string): Record<string, unknown> {
  return current?.route ? { "route.name": name } : { route: { name } };
}

/**
 * What the server's record gets on the target with the switch: its route
 * there (`route`, under the target's routeKey), or the game port it gets
 * there with its route dropped (a server reached by name on a host that does
 * not route), or the port picked for it.
 */
function onTarget(move: IServerMove, current: Pick<IServer, "route"> | null): RecordChange {
  if (move.route) {
    return { set: { ...routeNamed(current, move.route.name), routeKey: routeKeyOf(move.to, move.route.name) }, unset: {} };
  }
  return {
    set: move.port ? { port: move.port } : {},
    unset: move.previousRoute ? { route: 1, routeKey: 1 } : {},
  };
}

/**
 * What the server's record gets back on the source (going back, or returning
 * after a failure): what the move says it had there. Its route there
 * (`previousRoute`) under the source's routeKey, or its port then and no
 * route: a name it took on the target since never goes with it. The PROXY
 * switch the source's folder may have on (`previousProxySetUp`) is owed again,
 * though a deploy on the target turned off the target's and cleared the
 * record's: the next deploy there without it turns it off (a redundant turning
 * off is harmless).
 */
function onSource(move: IServerMove, current: Pick<IServer, "route" | "proxySetUp"> | null): RecordChange {
  const proxy = move.previousProxySetUp && !current?.proxySetUp ? { proxySetUp: move.previousProxySetUp } : {};
  if (move.previousRoute) {
    const name = move.previousRoute.name;
    return {
      set: {
        ...routeNamed(current, name),
        routeKey: routeKeyOf(move.from, name),
        port: move.previousPort ?? ROUTER_PORT,
        ...proxy,
      },
      unset: {},
    };
  }
  return { set: { ...(move.previousPort ? { port: move.previousPort } : {}), ...proxy }, unset: { route: 1, routeKey: 1 } };
}

/**
 * What the server's record gets on the target again when an admin gives up a
 * going back (giveUpMove): what it had there when going back began
 * (`targetRoute`, `targetPort`; a going back begun before they were kept: the
 * move's port, its route being none).
 */
function againOnTarget(move: IServerMove, current: Pick<IServer, "route"> | null): RecordChange {
  if (move.targetRoute) {
    const name = move.targetRoute.name;
    return {
      set: { ...routeNamed(current, name), routeKey: routeKeyOf(move.to, name), port: move.targetPort ?? ROUTER_PORT },
      unset: {},
    };
  }
  const port = move.targetPort ?? move.port;
  return { set: port ? { port } : {}, unset: { route: 1, routeKey: 1 } };
}

/** The record's route went from one host to the other: both are sent their routes (a failure is logged). */
async function syncHosts(move: Pick<IServerMove, "from" | "to">): Promise<void> {
  await syncAfterChange(move.from);
  await syncAfterChange(move.to);
}

function unreachable(err: unknown): boolean {
  return isHostError(err) && err.code === "HOST_UNREACHABLE";
}

function notThere(err: unknown): boolean {
  return isHostError(err) && err.code === "NOT_FOUND";
}

function messageOf(err: unknown): string {
  return publicErrorMessage(err, "The move failed");
}

function refOf(move: IServerMove): ServerRef {
  return { id: move.serverId.toString(), projectKey: move.projectKey, identifier: move.identifier };
}

function normaliseHost(value: unknown): string {
  if (value === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  if (typeof value === "string" && /^[a-f0-9]{24}$/.test(value)) return value;
  throw badRequest("Not a host");
}

async function hostName(id: string): Promise<string> {
  if (id === LOCAL_HOST_ID) return LOCAL_HOST_ID;
  const node = await NodeModel.findById(id).select("name").lean<{ name?: string }>();
  return node?.name ?? id;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/** The states a move ends in after moving or going back. */
const ENDS = new Set(["moved", "failed", "reverted"]);

/**
 * Holds the names a move's server gave up for its project (issue #94), as
 * the move ends, its record already where it stays: its name on the source,
 * its name on the target once its record was switched there (a move), or the
 * name it had there (a going back). Written while the move still keeps them
 * (mayBringBack, its mark), so none is free for another project in between.
 * A name a server has there as it ends was not given up: the server's own
 * (a move that failed or went back, #94 B-M3) or, after a hold that ended,
 * another server's; it is not held.
 */
async function holdMoveNames(move: IServerMove): Promise<void> {
  const names: [string, string][] = [];
  if (move.previousRoute?.name) names.push([move.from, move.previousRoute.name]);
  // A move that failed while switching never had its record there ("switching" ends a move only before the switch).
  if (move.state === "moving" && !PRE_SWITCH.includes(move.step) && move.step !== "switching" && move.route?.name) {
    names.push([move.to, move.route.name]);
  }
  if (move.state === "reverting" && move.targetRoute?.name) names.push([move.to, move.targetRoute.name]);
  for (const [host, name] of names) {
    if (await ServerModel.exists({ ...onHost(host), "route.name": name })) continue;
    await holdRouteName(host, name, move.projectKey);
  }
}

/** Writes to the move, as long as the driver it was read under still drives it. */
async function save(move: IServerMove, set: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> {
  if (typeof set.state === "string" && ENDS.has(set.state) && (move.state === "moving" || move.state === "reverting")) {
    await holdMoveNames(move);
  }
  const result = await ServerMoveModel.updateOne(
    { _id: move._id, driver: move.driver ?? moves().driver },
    { $set: set, ...extra },
  );
  if (result.matchedCount === 0) throw new Abandoned();
}

/**
 * The server's mark goes, and with it, in the same write, the ports it held
 * on the host it is not on (see port-reservations: its keys only grow while
 * it is marked).
 */
async function clearMark(move: IServerMove): Promise<void> {
  await unmark(move.serverId, move._id);
}

/**
 * Writes down a move's end. `went`: the server's address changed with it, to
 * the target (a move) or back to the source (a going back): what players
 * typed before and type after.
 */
async function audit(
  move: IServerMove,
  result: "moved" | "failed" | "reverted" | "givenUp",
  actor: string,
  error?: string,
  went?: "there" | "back",
) {
  const [from, to] = await Promise.all([hostName(move.from), hostName(move.to)]);
  const address = went
    ? await addressChange(move, went).catch((err) => {
        console.warn(`[move] ${move._id}: its addresses could not be worked out for the audit log:`, messageOf(err));
        return null;
      })
    : null;
  await logAction(move.projectKey, "SERVER_MOVED", actor, {
    serverId: move.serverId.toString(),
    name: move.serverName,
    // A revert goes the other way.
    ...(result === "reverted" ? { from: to, to: from, fromId: move.to, toId: move.from } : { from, to, fromId: move.from, toId: move.to }),
    result,
    ...(address ? { addressBefore: address.before, addressAfter: address.after } : {}),
    ...(error ? { error } : {}),
    ...(move.runId ? { runId: move.runId.toString() } : {}),
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
}

function syncLater(hostId: string): void {
  if (hostId === LOCAL_HOST_ID) return;
  void syncAutonomy(hostId).catch((err) => console.warn(`[move] Sending node ${hostId} its list failed:`, err));
}

// ---------------------------------------------------------------------------
// Starting a move
// ---------------------------------------------------------------------------

export interface MoveOptions {
  /** Seconds of chat warning before the stop; 0: none. */
  warnSeconds?: number;
  /** The run of "empty this host" it is part of. */
  runId?: mongoose.Types.ObjectId;
  /**
   * Another game port on the target, for one whose own port is taken there;
   * for a server reached by name moving to a host that does not route, the
   * port it gets there (needed). Not used for one that keeps its name.
   */
  port?: number;
  /**
   * The name a server reached by name gets on a host that routes, when not
   * its own (taken there). Not used for any other move.
   */
  route?: { name: string };
}

/** `route` of a move's request: `{ name }` with a name (400 ROUTE_NAME_INVALID otherwise); absent: none. */
function parseMoveRoute(value: unknown): { name: string } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest('The route is { "name": … }');
  const { name, ...rest } = value as { name?: unknown };
  if (Object.keys(rest).length) throw badRequest(`Unknown fields of the route: ${Object.keys(rest).join(", ")}`);
  return { name: parseRouteName(name) };
}

function assertGamePort(port: unknown): asserts port is number | undefined {
  if (port === undefined) return;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw badRequest("A port must be a whole number between 1 and 65535");
  }
}

/** Moves whose copy left behind waits for a confirmation. */
const AWAITING = { $or: [{ state: { $in: ["moved", "reverted"] } }, { state: "failed", asideOnTarget: true }] };

/** Whether a move's copy left behind waits for a confirmation. */
export function awaitsConfirmation(move: Pick<IServerMove, "state" | "asideOnTarget">): boolean {
  return move.state === "moved" || move.state === "reverted" || (move.state === "failed" && move.asideOnTarget);
}

/** Whether the server has a move that is not over: under way, waiting for a confirmation, or owing a cleanup. */
async function openMoveOf(serverId: mongoose.Types.ObjectId): Promise<IServerMove | null> {
  return ServerMoveModel.findOne({
    serverId,
    $or: [{ state: { $in: [...ACTIVE] } }, ...AWAITING.$or, { pending: { $ne: [] } }],
  }).lean<IServerMove>();
}

export const MOVE_PENDING = "MOVE_PENDING";
export const MOVE_SAME_HOST = "MOVE_SAME_HOST";
export const NOT_ENOUGH_DISK = "NOT_ENOUGH_DISK";
export const MOVE_VERIFY_FAILED = "MOVE_VERIFY_FAILED";
/** A server reached by name moves to a host that does not route by name: it needs a port of its own there. */
export const PORT_NEEDED = "PORT_NEEDED";
const PORT_NEEDED_TEXT =
  "The server is reached by name, which that host does not do: give it a game port of its own there";
/**
 * Going back on a move made before moves kept the server's port
 * (`previousPort`), once the server was switched to a name on the target: its
 * port on the source is known nowhere any more. Switched back to a port of its
 * own, it goes back with that one.
 */
export const ROUTED_SERVER_MOVE = "ROUTED_SERVER_MOVE";
const ROUTED_SERVER_MOVE_TEXT = "Switch this server to its own port before you go back.";

function routedServerMove(): HttpError {
  return new HttpError(409, ROUTED_SERVER_MOVE_TEXT, ROUTED_SERVER_MOVE);
}

/** What a server gets on the target, and the ports checked there for it. */
interface MovePlan {
  /** Its name there, on a host that routes; null: it is reached by a port of its own there. */
  route: { name: string } | null;
  /** The game port it gets there, when not its own (always, for a route dropped). */
  port?: number;
  ports: number[];
}

/**
 * A server reached by name keeps its name on a host that routes (or takes
 * `name`, its own being taken there): no game port is checked there. Anywhere
 * else it needs a port of its own (400 PORT_NEEDED without one). A server of
 * its own port keeps it, or takes `port`; on a host that routes, never 25565
 * (the router's: port-check refuses it).
 */
async function planMove(server: IServer, target: string, port: number | undefined, name: string | undefined): Promise<MovePlan> {
  const rcon = typeof server.rconPort === "number" ? [server.rconPort] : [];
  const routed = server.route?.name;
  if (routed && (await hostRouting(target)) === "on") return { route: { name: name ?? routed }, ports: rcon };
  if (routed) {
    if (port === undefined) throw new HttpError(400, PORT_NEEDED_TEXT, PORT_NEEDED);
    if (port === server.rconPort) throw badRequest("The game port cannot be the server's RCON port");
    return { route: null, port, ports: [port, ...rcon] };
  }
  // Its own port is no other port.
  const other = port !== undefined && port !== server.port ? port : undefined;
  if (other !== undefined && other === server.rconPort) {
    throw badRequest("The game port cannot be the server's RCON port");
  }
  return { route: null, ...(other !== undefined ? { port: other } : {}), ports: [other ?? server.port, ...rcon] };
}

/**
 * Checks what a move needs, marks the server and starts the move in the
 * background. `done` ends when the move did (moved or failed). Permissions
 * are the caller's business (requestMove, host-empty.service).
 */
export async function beginMove(
  serverId: string,
  to: string,
  userId: string,
  options: MoveOptions = {},
): Promise<{ move: IServerMove; done: Promise<void> }> {
  await connectDB();
  const warnSeconds = options.warnSeconds ?? 0;
  if (!Number.isInteger(warnSeconds) || warnSeconds < 0 || warnSeconds > WARN_SECONDS_MAX) {
    throw badRequest(`The chat warning must be 0 to ${WARN_SECONDS_MAX} seconds`);
  }
  const target = normaliseHost(to);
  assertGamePort(options.port);
  const asked = parseMoveRoute(options.route);
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) throw notFound("Server not found");
  const from = hostIdOf(server);
  if (from === target) throw new HttpError(400, "The server is on that host already", MOVE_SAME_HOST);
  if (target !== LOCAL_HOST_ID && (await isRemovedNode(target))) throw badRequest("No such node");
  for (const id of [from, target]) {
    if (!reachable(id)) {
      throw new HttpError(503, "Both hosts must be reachable to move a server", "HOST_UNREACHABLE");
    }
  }
  // A PROXY switch the source may have set in its folder is turned off by the
  // first deploy on the target (proxyOff), which a runner too old for routing refuses.
  if (server.proxySetUp && !(await speaksRouting(target))) throw routingNeedsUpdate();
  // It would be started on the target: not with the image's autopause where the target hardens.
  await assertNoAutopauseWhenHardened(server, target);
  if (await openMoveOf(server._id)) {
    throw new HttpError(
      409,
      "An earlier move of this server is not over: confirm it, go back, or wait for its cleanup",
      MOVE_PENDING,
    );
  }
  if (await BackupModel.exists({ serverId: server._id, status: { $in: ["pending", "in_progress"] } })) {
    throw new HttpError(409, "A backup of the server is being made; try again when it has ended", "BACKUP_RUNNING");
  }

  const routed = server.route?.name;
  const move = await withServerNamesLock(target, async () => {
    // Its ports, folder name and route name on the target: free now, and kept
    // for it by its mark until it is there (port-check, server-folders,
    // server-routing), as is a route's place there.
    const plan = await planMove(server, target, options.port, asked?.name);
    await assertPortsFree({ ports: plan.ports, host: target, exceptServerId: serverId });
    await assertMoveNamesFree(server, target, plan.route?.name);
    if (plan.route) {
      await assertRouteRoom(target);
      // A name of the project's there: within its quota on the target, as a new server's.
      await assertRouteQuota(target, server.projectKey, plan.route.name);
    }

    const created = await ServerMoveModel.create({
      serverId: server._id,
      projectKey: server.projectKey,
      identifier: server.identifier,
      serverName: server.name,
      from,
      to: target,
      startedBy: userId,
      ...(options.runId ? { runId: options.runId } : {}),
      // What it had, for going back; what it gets.
      previousPort: server.port,
      ...(routed ? { previousRoute: { name: routed } } : {}),
      ...(server.proxySetUp ? { previousProxySetUp: server.proxySetUp } : {}),
      ...(plan.port !== undefined ? { port: plan.port } : {}),
      ...(plan.route ? { route: plan.route } : {}),
      state: "moving",
      // It waits for its turn first, the server still running (MOVES_PER_NODE).
      step: "queued",
      driver: moves().driver,
      warnSeconds,
    });
    const mark = {
      id: created._id,
      to: target,
      since: new Date(),
      ...(plan.port !== undefined ? { port: plan.port } : {}),
      ...(plan.route ? { routeName: plan.route.name } : {}),
    };
    let marked;
    try {
      marked = await ServerModel.updateOne(
        {
          _id: server._id,
          move: null,
          restoringSince: null,
          // Switched, renamed or given other ports meanwhile: the checks were for what it had.
          ...keyedAs(server),
          ...(routed ? { "route.name": routed } : { route: null }),
          status: { $in: ["running", "stopped", "error"] },
          ...onHost(from),
        },
        {
          $set: { move: mark },
          // Its ports on the target are reserved with the mark: another
          // panel process that gave one to another server meanwhile has it.
          $addToSet: { portKeys: { $each: markKeys(server, mark) } },
        },
      );
    } catch (err) {
      await ServerMoveModel.deleteOne({ _id: created._id });
      if (isPortKeyTaken(err)) throw portTakenRefusal(err);
      throw err;
    }
    if (marked.modifiedCount === 0) {
      await ServerMoveModel.deleteOne({ _id: created._id });
      throw new HttpError(
        409,
        "The server cannot be moved right now: it is starting, stopping, being restored or moved, or how players reach it changed",
        "SERVER_BUSY",
      );
    }
    return created;
  });

  // Its node must not start it on its own any more (alone.ts).
  syncLater(from);
  const done = drive(move._id.toString());
  return { move, done };
}

/**
 * A user's move of one server (design 6.10): the project's owner or an
 * admin, onto a host open to the project and online. A server reached by
 * name takes `route.name` there when its own is taken there, or `port` on a
 * host that does not route (planMove).
 */
export async function requestMove(
  serverId: string,
  to: unknown,
  userId: string,
  options: { warnSeconds?: unknown; port?: unknown; route?: unknown } = {},
): Promise<MoveView> {
  await connectDB();
  const server = await ServerModel.findById(serverId).select("projectKey").lean<IServer>();
  if (!server) throw notFound("Server not found");
  await assertProjectAdmin(server.projectKey, userId);
  const target = normaliseHost(to);
  const warn = options.warnSeconds ?? 0;
  if (typeof warn !== "number" || !Number.isInteger(warn) || warn < 0 || warn > WARN_SECONDS_MAX) {
    throw badRequest(`The chat warning must be 0 to ${WARN_SECONDS_MAX} seconds`);
  }
  assertGamePort(options.port);
  const route = parseMoveRoute(options.route);
  if (target !== LOCAL_HOST_ID) await placementFor(server.projectKey, target, { mustBeOnline: true });
  const { move } = await beginMove(serverId, target, userId, {
    warnSeconds: warn,
    port: options.port,
    ...(route ? { route } : {}),
  });
  return (await viewOf(move._id, userId))!;
}

/**
 * What a move of the server to `to` would give, before it starts (the move
 * dialog): what players type now and after it, whether the target routes by
 * name, and whether the name the server would have there is another's. For
 * whoever may move the server, onto a host open to its project. `name`: the
 * name asked for there; `port`: the game port asked for there.
 */
export async function movePreview(
  serverId: string,
  to: unknown,
  userId: string,
  options: { name?: unknown; port?: unknown } = {},
): Promise<MovePreview> {
  await connectDB();
  const server = mongoose.isValidObjectId(serverId)
    ? await ServerModel.findById(serverId).select("projectKey host port route").lean<IServer>()
    : null;
  if (!server) throw notFound("Server not found");
  await assertProjectAdmin(server.projectKey, userId);
  const target = normaliseHost(to);
  const from = hostIdOf(server);
  if (from === target) throw new HttpError(400, "The server is on that host already", MOVE_SAME_HOST);
  if (target !== LOCAL_HOST_ID) await placementFor(server.projectKey, target, { mustBeOnline: false });
  const name = options.name === undefined ? undefined : parseRouteName(options.name);
  assertGamePort(options.port);
  const port = options.port;

  const routing = await hostRouting(target);
  const routed = server.route?.name;
  // As planMove gives it: its name there, or a port of its own (one given, for a server reached by name).
  const there = routed && routing === "on" ? (name ?? routed) : null;
  const after: Reach = there
    ? { port: ROUTER_PORT, route: { name: there } }
    : routed
      ? port === undefined
        ? null
        : { port }
      : { port: port ?? server.port };
  const before: Reach = routed ? { port: server.port, route: { name: routed } } : { port: server.port };
  return {
    address: await addressesOf(from, target, before, after),
    target: { routing, nameTaken: there ? !(await isRouteNameFree(target, there, serverId, server.projectKey)) : false },
  };
}

// ---------------------------------------------------------------------------
// Driving a move
// ---------------------------------------------------------------------------

/** Runs a move's steps in this process until it ends, waits, or another process takes it. */
export function driveMove(moveId: string): Promise<void> {
  return drive(moveId);
}

function drive(moveId: string): Promise<void> {
  const s = moves();
  const running = s.driving.get(moveId);
  // Asked for while a drive runs (a confirmation, a going back): one more
  // pass once it has stopped. The running one may be past its last look at
  // the move (ending it, it reads it no more) and would leave what was asked
  // for the minute's settling.
  if (running) return running.then(() => drive(moveId));
  // Who drives: a process that took the move over (a restart) has another id.
  const me = s.driver;
  const work = (async () => {
    for (;;) {
      const move = await ServerMoveModel.findById(moveId);
      if (!move || move.driver !== me || s.driver !== me) return;
      if (!(ACTIVE as readonly string[]).includes(move.state)) return;
      try {
        await stepOnce(move);
        // A host it waited for was there again.
        if (move.waitingFor) await ServerMoveModel.updateOne({ _id: move._id, driver: me }, { $unset: { waitingFor: 1 } });
        // A step of going back that failed before worked now: its reason is gone.
        if (move.error && move.state === "reverting") {
          await ServerMoveModel.updateOne(
            { _id: move._id, driver: me, state: "reverting" },
            { $unset: { error: 1, errorCode: 1, errorParams: 1 } },
          );
        }
      } catch (err) {
        if (err instanceof Abandoned) return;
        const stop = await onFailure(moveId, err, me).catch((failure) => {
          if (!(failure instanceof Abandoned)) console.error(`[move] ${moveId}: handling a failure failed:`, failure);
          return true;
        });
        if (stop) return;
      }
    }
  })().finally(() => {
    if (s.driving.get(moveId) === work) s.driving.delete(moveId);
  });
  s.driving.set(moveId, work);
  return work;
}

async function stepOnce(move: IServerMove): Promise<void> {
  if (move.state === "confirming") return removeLeftCopy(move);
  if (move.state === "reverting") return revertStep(move);
  switch (move.step) {
    case "queued":
      return stepQueue(move);
    case "marked":
    case "stopping":
      return stepStop(move);
    case "listing":
      return stepList(move);
    case "copying":
      return stepCopy(move);
    case "verifying":
      return stepVerify(move);
    case "backups":
      return stepBackups(move);
    case "switching":
      return stepSwitch(move);
    case "switched":
      return stepPlace(move);
    case "placed":
      return stepStart(move);
    case "starting":
      return stepStarted(move);
    case "settingAside":
      return stepSetAside(move);
    case "returning":
      return finishReturn(move);
    default:
      throw moveFailure(`A move cannot go on from step ${move.step}`);
  }
}

function failureFields(failure: MoveFailure): Record<string, unknown> {
  return { error: failure.error, errorCode: failure.errorCode, errorParams: failure.errorParams };
}

/** What a failure ends in; true when the move is not to be driven on now. */
async function onFailure(moveId: string, err: unknown, me: string): Promise<boolean> {
  const move = await ServerMoveModel.findById(moveId);
  // Taken over meanwhile: the new driver ends it.
  if (!move || move.driver !== me) return true;
  console.warn(`[move] ${moveId} (${move.serverName}, step ${move.step}):`, messageOf(err));
  if (move.state === "reverting" || move.state === "confirming") {
    // Half of a revert or a confirmation is no state to stop in: it is tried
    // again when the hosts can be reached (settleMoves), or given up by an admin.
    await save(move, failureFields(failureOf(err)));
    scheduleSettle();
    return true;
  }
  if (move.state !== "moving") return true;
  if (PRE_SWITCH.includes(move.step) || (move.step === "switching" && !(await switched(move)))) {
    await failBeforeSwitch(move, err);
    return true;
  }
  if (move.step === "returning") {
    await save(move, failureFields(failureOf(err)));
    scheduleSettle();
    return true;
  }
  // Past the switch the server's record is on the target. A target that was
  // revoked is no place to wait for: everything goes back to the source.
  if (await hostRevoked(move.to)) {
    await returnToSource(move, moveFailure("The target node was revoked; the move went back to the source", "TARGET_REVOKED"));
    return true;
  }
  if (move.step === "settingAside" || move.step === "done") {
    // The server runs on the target: the last step is tried again, never
    // undone (it sets the source's folder aside, which is idempotent).
    scheduleSettle();
    return true;
  }
  if (unreachable(err) || !reachable(move.to)) {
    // A target that is away is waited for: the move goes on when it is back.
    await save(move, { waitingFor: move.to });
    scheduleSettle();
    return true;
  }
  await returnToSource(move, err);
  return true;
}

async function switched(move: IServerMove): Promise<boolean> {
  const server = await ServerModel.findById(move.serverId).select("host").lean();
  return !!server && hostIdOf(server) === move.to;
}

// --- its turn ----------------------------------------------------------------

function withSlotLock<T>(work: () => Promise<T>): Promise<T> {
  const s = moves();
  const result = s.slots.then(work, work);
  s.slots = result.catch(() => {});
  return result;
}

/**
 * Whether a move may copy now: fewer than MOVES_PER_NODE moves copy on each
 * of its nodes, and no move that waits longer on one of them is before it.
 * The panel's own machine takes no slot.
 */
async function mayCopyNow(move: IServerMove): Promise<boolean> {
  const nodes = [...new Set([move.from, move.to])].filter((h) => h !== LOCAL_HOST_ID);
  if (!nodes.length) return true;
  const onNodes = { $or: [{ from: { $in: nodes } }, { to: { $in: nodes } }] };
  const copying = await ServerMoveModel.find({
    _id: { $ne: move._id },
    state: "moving",
    step: { $in: HOLDS_SLOT },
    ...onNodes,
  })
    .select("from to")
    .lean<Pick<IServerMove, "from" | "to">[]>();
  if (nodes.some((n) => copying.filter((m) => m.from === n || m.to === n).length >= MOVES_PER_NODE)) return false;
  const before = await ServerMoveModel.exists({
    _id: { $ne: move._id },
    state: "moving",
    step: "queued",
    $and: [
      onNodes,
      { $or: [{ createdAt: { $lt: move.createdAt } }, { createdAt: move.createdAt, _id: { $lt: move._id } }] },
    ],
  });
  return !before;
}

async function stepQueue(move: IServerMove): Promise<void> {
  const go = await withSlotLock(async () => {
    if (!(await mayCopyNow(move))) return false;
    await save(move, { step: "marked" });
    return true;
  });
  if (!go) await sleep(moveTiming.queuePollMs);
}

// --- 1, 2: stop ------------------------------------------------------------

function warnLine(seconds: number): string {
  return (
    `say [Aethera] This server moves to another machine in ${seconds} s and is back shortly. ` +
    `/ Dieser Server zieht in ${seconds} s auf einen anderen Rechner um und ist gleich wieder da.`
  );
}

async function stepStop(move: IServerMove): Promise<void> {
  const server = await ServerModel.findById(move.serverId).lean<IServer>();
  if (!server) throw moveFailure("The server is gone", "SERVER_GONE");
  const running =
    move.step === "marked" ? server.status === "running" || server.status === "starting" : move.wasRunning;
  // Kept before the stop: a panel that stops in the middle of it still
  // knows to start the server again.
  if (move.step === "marked") await save(move, { step: "stopping", wasRunning: running, stoppedByMove: running });
  if (running && move.warnSeconds > 0 && server.containerId) {
    await hostOf(move.from)
      .containers.sendLine(server.containerId, warnLine(move.warnSeconds))
      .catch((err) => console.warn(`[move] The chat warning did not get through:`, messageOf(err)));
    await sleep(move.warnSeconds * 1000);
  }
  await stopForMove(move.serverId.toString(), move._id.toString(), move.startedBy.toString());
  await save(move, { step: "listing" });
}

// --- 3: list ---------------------------------------------------------------

function receiveMargin(bytes: number): number {
  return Math.max(256 * 1024 * 1024, Math.ceil(bytes * 0.05));
}

const GIB = 1024 * 1024 * 1024;

async function assertRoom(move: IServerMove, folderBytes: number, archiveBytes: number): Promise<void> {
  const capacity = await hostOf(move.to)
    .system.capacity()
    .catch(() => null);
  const data = capacity?.disk.data;
  const backup = capacity?.disk.backup;
  // A backup folder whose disk could not be measured counts on the data disk.
  const sameDisk = !!data && (!backup || (data.total === backup.total && data.free === backup.free));
  const short = (free: number, needed: number) => needed > free;
  const folderNeeds = folderBytes + receiveMargin(folderBytes);
  const archivesNeed = archiveBytes ? archiveBytes + receiveMargin(archiveBytes) : 0;
  if (
    (data && short(data.free, sameDisk ? folderNeeds + archivesNeed : folderNeeds)) ||
    (backup && !sameDisk && archivesNeed && short(backup.free, archivesNeed))
  ) {
    const needed = (folderNeeds + archivesNeed) / GIB;
    throw new MoveError(
      409,
      `Not enough free disk on the target: about ${needed.toFixed(1)} GiB are needed for the server and its backups`,
      NOT_ENOUGH_DISK,
      { gib: Number(needed.toFixed(1)) },
    );
  }
}

/** A file name not given to another archive of the same move: "-2", "-3", … before its extension. */
function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name;
  const dot = name.indexOf(".", 1);
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; taken.has(candidate); n++) candidate = `${stem}-${n}${ext}`;
  taken.add(candidate);
  return candidate;
}

/** The server's archives on the source, and where each goes on the target. */
async function planBackups(move: IServerMove): Promise<IMoveBackup[]> {
  const records = await BackupModel.find({ serverId: move.serverId }).sort({ createdAt: 1 }).lean();
  if (records.some((b) => b.status === "pending" || b.status === "in_progress")) {
    throw new HttpError(409, "A backup of the server is being made; try again when it has ended", "BACKUP_RUNNING");
  }
  const taken = new Set<string>();
  const planned: IMoveBackup[] = [];
  for (const backup of records) {
    if (backup.status !== "completed" || hostIdOf(backup) !== move.from) continue;
    let location: string;
    try {
      location = placeLocation(move.from, backup.path);
    } catch {
      // A record whose file is not in the backup folder: nothing reads it
      // (backup.service reports those once); it stays as it is.
      continue;
    }
    const name = uniqueName(path.posix.basename(location), taken);
    planned.push({
      backupId: backup._id,
      fromHost: move.from,
      fromPath: backup.path,
      toHost: move.to,
      toPath: recordPath(move.to, `${move.serverId.toString()}/${name}`),
      size: backup.size,
      copied: false,
    });
  }
  return planned;
}

async function stepList(move: IServerMove): Promise<void> {
  const ref = refOf(move);
  // A change to its files that began before the mark ends first, and is in the copy.
  if (!(await writesSettled(move.serverId.toString(), moveTiming.writesWaitMs))) {
    throw moveFailure("A change to the server's files did not end; try again later");
  }
  // The node's folder is always named the new way; the panel's machine may
  // still have one of the older naming, which it says itself.
  const sourceFolder =
    move.from === LOCAL_HOST_ID
      ? (await getLocalHost().serverDir.locate(ref)).folder
      : `${move.projectKey}-${move.identifier}`;
  const source = hostOf(move.from);
  // From here on the folder is the move's: a host sets it aside, or takes it
  // out on the target, only while it carries this marker.
  await source.transfer.markServer(move._id.toString(), ref);
  const listing = await source.transfer.listServer(ref);
  if (listing.others > 0) {
    throw new MoveError(
      409,
      `The server's folder holds ${listing.others} entries that are neither files, folders nor links ` +
        "(sockets, pipes or devices); they cannot be copied. Remove them and try again.",
      "MOVE_UNCOPYABLE",
      { count: listing.others },
    );
  }
  const backups = await planBackups(move);
  await assertRoom(
    move,
    listing.bytes,
    backups.reduce((sum, b) => sum + (b.size ?? 0), 0),
  );
  await save(move, {
    step: "copying",
    sourceFolder,
    listing: {
      digest: listing.digest,
      files: listing.files,
      folders: listing.folders,
      links: listing.links,
      bytes: listing.bytes,
      parts: listing.parts,
    },
    backups,
  });
}

// --- 4, 5: copy and compare ------------------------------------------------

async function stepCopy(move: IServerMove): Promise<void> {
  const listing = move.listing!;
  const sent = await hostOf(move.from).transfer.sendServer(refOf(move), PANEL_WORK);
  // Read as it passes: what the target will say it got is not taken on its
  // word alone, and what the source sends must be what it listed.
  const passing = passFolder(sent.stream);
  try {
    await hostOf(move.to).transfer.receiveServer(move._id.toString(), passing.stream, {
      expect: { entries: listing.files + listing.folders + listing.links, bytes: listing.bytes },
      by: PANEL_WORK,
    });
  } catch (err) {
    await passing.stop();
    const failure = passing.failure();
    throw failure ? new HttpError(409, failure, MOVE_VERIFY_FAILED) : err;
  }
  const passed = passing.seen();
  const difference = passed
    ? listingDifference(listing, passed, "as it passed through the panel")
    : "it did not pass through the panel whole";
  if (difference) {
    throw new HttpError(409, `What the source sent is not what it listed: ${difference}`, MOVE_VERIFY_FAILED);
  }
  await save(move, { step: "verifying" });
}

/** What differs between the source's listing and the target's, in words; null when nothing does. */
export function listingDifference(
  want: Pick<FolderListing, "digest" | "files" | "folders" | "links" | "bytes" | "parts">,
  got: Pick<FolderListing, "digest" | "files" | "folders" | "links" | "bytes" | "parts">,
  gotWhere = "on the target",
): string | null {
  if (
    want.digest === got.digest &&
    want.files === got.files &&
    want.folders === got.folders &&
    want.links === got.links &&
    want.bytes === got.bytes
  ) {
    return null;
  }
  const theirs = new Map(got.parts.map((p) => [p.name, p.digest]));
  const ours = new Map(want.parts.map((p) => [p.name, p.digest]));
  const differing = [
    ...want.parts.filter((p) => theirs.get(p.name) !== p.digest).map((p) => p.name),
    ...got.parts.filter((p) => !ours.has(p.name)).map((p) => p.name),
  ];
  const counts =
    `${want.files} files, ${want.folders} folders, ${want.links} links, ${want.bytes} bytes on the source; ` +
    `${got.files}, ${got.folders}, ${got.links}, ${got.bytes} ${gotWhere}`;
  return differing.length
    ? `${counts}; differing: ${differing.slice(0, 10).join(", ")}${differing.length > 10 ? ", …" : ""}`
    : counts;
}

async function stepVerify(move: IServerMove): Promise<void> {
  const got = await hostOf(move.to).transfer.listReceived(move._id.toString());
  const difference = listingDifference(move.listing!, got);
  if (difference) {
    throw new HttpError(409, `The copy on the target is not the same as the source: ${difference}`, MOVE_VERIFY_FAILED);
  }
  if (got.foreign) {
    throw new MoveError(
      409,
      `${got.foreign} entries of the copy on the target do not belong to the game's user (1000:1000)`,
      "MOVE_FOREIGN_OWNER",
      { count: got.foreign },
    );
  }
  await save(move, { step: "backups" });
}

// --- 6: backups --------------------------------------------------------------

async function stepBackups(move: IServerMove): Promise<void> {
  const source = hostOf(move.from);
  const target = hostOf(move.to);
  for (const [i, backup] of move.backups.entries()) {
    if (backup.copied) continue;
    const from = placeLocation(backup.fromHost, backup.fromPath);
    const to = placeLocation(backup.toHost, backup.toPath);
    // The source's sum, which the copy (as it passes and on the target) must
    // match, is the checksum written down when the backup was made, if any.
    const name = path.posix.basename(from);
    const stored = await BackupModel.findById(backup.backupId).select("sha256").lean<{ sha256?: string }>();
    const sum = archiveToCopy(await source.transfer.checksumArchive(from), stored?.sha256);
    if (!sum) {
      throw new MoveError(
        409,
        `The backup ${name} on the source is not the one that was made: its checksum differs`,
        "BACKUP_CHECKSUM_DIFFERS",
        { name },
      );
    }
    // Kept before the copy: a copy that arrived but was not marked can be
    // known by it later, and removed (removeCopies).
    await save(move, { [`backups.${i}.size`]: sum.size, [`backups.${i}.sha256`]: sum.sha256 });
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
      // What just arrived is the move's own: receive never writes over an archive.
      await target.backups.remove(to).catch(() => {});
      throw new MoveError(
        409,
        `The copy of the backup ${name} on the target is not the same as the source`,
        "BACKUP_VERIFY_FAILED",
        { name },
      );
    }
    await save(move, { [`backups.${i}.copied`]: true });
  }
  await save(move, { step: "switching" });
}

// --- 7: switch ---------------------------------------------------------------

async function stepSwitch(move: IServerMove): Promise<void> {
  const server = await ServerModel.findById(move.serverId).select("host move route").lean<IServer>();
  if (!server?.move || !server.move.id.equals(move._id)) {
    throw moveFailure("The server is no longer marked for this move", "MOVE_MARK_LOST");
  }
  if (hostIdOf(server) === move.from) {
    // The one write everything else follows: from here on the server is on
    // the target, with its route there (or a port of its own there).
    const there = onTarget(move, server);
    await serverToHost({ _id: move.serverId, "move.id": move._id, ...onHost(move.from) }, move.to, move, {
      set: there.set,
      unset: { ...there.unset, nodeReports: 1 },
    });
    if (!(await switched(move))) throw moveFailure("The server's record could not be switched", "MOVE_SWITCH_FAILED");
  }
  await switchBackups(move, "forward");
  // The source's router drops its name, the target's takes it (made live by its start there).
  await syncHosts(move);
  await save(move, { step: "switched" });
}

/** Each copied archive's record to the target (or back), as far as it is not there yet. */
async function switchBackups(move: IServerMove, way: "forward" | "back"): Promise<void> {
  for (const backup of move.backups) {
    if (!backup.copied) continue;
    const [fromHost, fromPath, toHostId, toPath] =
      way === "forward"
        ? [backup.fromHost, backup.fromPath, backup.toHost, backup.toPath]
        : [backup.toHost, backup.toPath, backup.fromHost, backup.fromPath];
    await BackupModel.updateOne(
      { _id: backup.backupId, ...onHost(fromHost), path: fromPath },
      toHost(toHostId, { set: { path: toPath } }),
    );
  }
}

// --- 8: place ----------------------------------------------------------------

async function stepPlace(move: IServerMove): Promise<void> {
  syncLater(move.from);
  assertReachable(move.to);
  const target = hostOf(move.to);
  try {
    await target.transfer.placeReceived(move._id.toString(), refOf(move));
  } catch (err) {
    // Put in place already, by a panel that stopped before it wrote so down:
    // the folder there is the move's when it is the same as the source's.
    if (!notThere(err)) throw err;
    const there = await target.transfer.listServer(refOf(move)).catch(() => null);
    if (!there || listingDifference(move.listing!, there)) throw err;
  }
  await save(move, { step: "placed", placed: true });
}

// --- 9: start on the target ------------------------------------------------

async function lastLines(host: Host, containerId: string): Promise<string[]> {
  try {
    return (await host.containers.tailLogs(containerId, LOG_LINES_KEPT)).map((l) => l.message);
  } catch {
    return [];
  }
}

/**
 * Waits until the server logs that it is up, as long as its container runs.
 * A host that goes away meanwhile is no failed start: that is waited for.
 */
async function waitUntilReady(hostId: string, containerId: string): Promise<{ ok: boolean; lines: string[] }> {
  const host = hostOf(hostId);
  const end = Date.now() + moveTiming.startTimeoutMs;
  for (;;) {
    assertReachable(hostId);
    let seen: Awaited<ReturnType<Host["containers"]["inspect"]>>;
    try {
      seen = await host.containers.inspect(containerId);
    } catch (err) {
      if (unreachable(err)) throw err;
      seen = null;
    }
    const lines = await host.containers.tailLogs(containerId, 200).catch(() => []);
    if (lines.some((l) => READY_LINE.test(l.message))) return { ok: true, lines: [] };
    if (!seen?.state?.running || seen.state.status === "restarting" || Date.now() > end) {
      return { ok: false, lines: lines.slice(-LOG_LINES_KEPT).map((l) => l.message) };
    }
    await sleep(moveTiming.startPollMs);
  }
}

async function stepStart(move: IServerMove): Promise<void> {
  if (!move.wasRunning) {
    await save(move, { step: "settingAside" });
    return;
  }
  assertReachable(move.to);
  await save(move, { step: "starting", startedOnTarget: true });
  await startOnTarget(move);
}

async function startOnTarget(move: IServerMove): Promise<void> {
  let containerId: string;
  try {
    ({ containerId } = await startForMove(move.serverId.toString(), move._id.toString(), move.startedBy.toString()));
  } catch (err) {
    if (unreachable(err)) throw err;
    const server = await ServerModel.findById(move.serverId).select("containerId").lean();
    throw new StartFailed(
      `The server could not be started on the target: ${messageOf(err)}`,
      server?.containerId ? await lastLines(hostOf(move.to), server.containerId) : [],
    );
  }
  const ready = await waitUntilReady(move.to, containerId);
  if (!ready.ok) throw new StartFailed("The server did not report running on the target", ready.lines, "MOVE_NOT_READY");
  await save(move, { step: "settingAside" });
}

/**
 * A start on the target that a panel restart came between: up, or started
 * now when the start was not through. The target is waited for when away.
 */
async function stepStarted(move: IServerMove): Promise<void> {
  assertReachable(move.to);
  await syncServerStatus(move.serverId.toString()).catch(() => null);
  const server = await ServerModel.findById(move.serverId).select("status containerId").lean();
  if (server?.status === "running" && server.containerId) {
    const ready = await waitUntilReady(move.to, server.containerId);
    if (ready.ok) {
      await save(move, { step: "settingAside" });
      return;
    }
    throw new StartFailed("The server did not report running on the target", ready.lines, "MOVE_NOT_READY");
  }
  await startOnTarget(move);
}

// --- the end: the source's folder stays, set aside ---------------------------

async function stepSetAside(move: IServerMove): Promise<void> {
  let aside = false;
  if (reachable(move.from)) {
    try {
      await hostOf(move.from).transfer.setAside(move._id.toString(), move.sourceFolder!);
      aside = true;
    } catch (err) {
      console.warn(`[move] ${move._id}: the source's folder could not be set aside yet:`, messageOf(err));
    }
  }
  // Where it stays is decided: the ports it held on the source are free
  // before the move reads as ended (see port-reservations).
  await settleKeys(move.serverId, move._id);
  const archives = move.backups.filter((b) => b.copied).reduce((sum, b) => sum + (b.size ?? 0), 0);
  await save(move, {
    state: "moved",
    step: "done",
    asideOnSource: aside,
    leftBytes: (move.listing?.bytes ?? 0) + archives,
    pending: aside ? [] : ["setAside"],
    finishedAt: new Date(),
  });
  await clearMark(move);
  syncLater(move.to);
  await audit(move, "moved", move.startedBy.toString(), undefined, "there");
  if (!aside) scheduleSettle();
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/**
 * Removes the archives a move copied onto the target, where no record refers
 * to them and they are what the source has (by checksum): an archive that is
 * not the move's own is never touched.
 */
async function removeCopies(move: IServerMove): Promise<void> {
  const target = hostOf(move.to);
  for (const backup of move.backups) {
    if (!backup.copied && !backup.sha256) continue;
    if (await archiveReferenced(backup.toHost, backup.toPath)) continue;
    const location = placeLocation(backup.toHost, backup.toPath);
    let there;
    try {
      there = await target.transfer.checksumArchive(location);
    } catch (err) {
      if (notThere(err)) continue;
      throw err;
    }
    if (there.sha256 === backup.sha256 && there.size === backup.size) await target.backups.remove(location);
  }
}

/**
 * Puts the source's folder back where it was if the move set it aside:
 * never is a server started over an empty folder while its own is aside.
 */
async function putBackAside(move: IServerMove): Promise<void> {
  if (!move.sourceFolder) return;
  try {
    // Done already, or never set aside (only the folder is there): no error.
    await hostOf(move.from).transfer.restoreAside(move._id.toString(), move.sourceFolder);
  } catch (err) {
    if (notThere(err)) throw moveFailure("The server's folder is not on its source any more");
    throw err;
  }
  if (move.asideOnSource) await ServerMoveModel.updateOne({ _id: move._id }, { $set: { asideOnSource: false } });
}

/**
 * Puts the source's folder back (putBackAside) for a server that is not
 * started there again; says whether that is still owed: the source is away,
 * or putting it back failed. One whose folder is not there at all is owed
 * nothing.
 */
async function putBackNowOrOwe(move: IServerMove): Promise<boolean> {
  if (!reachable(move.from)) return true;
  try {
    await putBackAside(move);
    return false;
  } catch (err) {
    console.warn(`[move] ${move._id}: the source's folder could not be put back yet:`, messageOf(err));
    return !(err instanceof MoveError);
  }
}

/**
 * Starts the server on its source again; says whether that is still owed.
 * What the server does there is looked at first: one that still runs (a
 * restart came during the chat warning) is left running, and a stop that a
 * restart cut is finished before the start.
 */
async function restartOnSource(move: IServerMove): Promise<{ owed: boolean; error?: string }> {
  if (!reachable(move.from)) return { owed: true };
  const serverId = move.serverId.toString();
  const id = move._id.toString();
  const actor = move.startedBy.toString();
  try {
    await putBackAside(move);
    const before = await ServerModel.findById(move.serverId).select("status").lean<Pick<IServer, "status">>();
    await syncServerStatus(serverId);
    const now = await ServerModel.findById(move.serverId).select("status").lean<Pick<IServer, "status">>();
    if (now?.status === "running" || now?.status === "starting") {
      if (before?.status !== "stopping") return { owed: false };
      await stopForMove(serverId, id, actor);
    }
    await startForMove(serverId, id, actor);
    return { owed: false };
  } catch (err) {
    if (unreachable(err)) return { owed: true };
    return { owed: false, error: messageOf(err) };
  }
}

/** A failure before the switch: the server is where it was, and runs again if it ran. */
async function failBeforeSwitch(move: IServerMove, err: unknown): Promise<void> {
  const pending = new Set<MoveCleanup>(move.pending);
  const failure = failureOf(err);
  let error = failure.error;
  let notRestarted = false;
  if (reachable(move.to)) {
    await hostOf(move.to)
      .transfer.discardReceived(move._id.toString())
      .catch(() => pending.add("discardStaging"));
    await removeCopies(move).catch(() => pending.add("removeCopies"));
  } else if (!(await hostRevoked(move.to))) {
    pending.add("discardStaging");
    if (move.backups.some((b) => b.copied || b.sha256)) pending.add("removeCopies");
  }
  if (move.stoppedByMove) {
    const restarted = await restartOnSource(move);
    if (restarted.owed) pending.add("restartOnSource");
    if (restarted.error) {
      notRestarted = true;
      error += ` (it could not be started again: ${restarted.error})`;
    }
  }
  await settleKeys(move.serverId, move._id);
  await save(
    move,
    { state: "failed", ...failureFields(failure), error, notRestarted, pending: [...pending], finishedAt: new Date() },
    { $unset: { waitingFor: 1 } },
  );
  if (!HOLDS_MARK.some((p) => pending.has(p))) await clearMark(move);
  syncLater(move.from);
  await audit(move, "failed", move.startedBy.toString(), error);
  if (pending.size) scheduleSettle();
}

/** Removes the server's containers on a host: the one it knows, and any running one with its names. */
async function removeServerContainers(host: Host, ref: ServerRef, known?: string | null): Promise<void> {
  const ids = new Set<string>(known ? [known] : []);
  for (const c of await host.containers.listRunningServers()) {
    if (c.labels["aethera.project"] === ref.projectKey && c.labels["aethera.identifier"] === ref.identifier) ids.add(c.id);
  }
  for (const id of ids) {
    try {
      await host.containers.remove(id, { mode: "force" });
    } catch (err) {
      if (!(isHostError(err) && err.code === "CONTAINER_NOT_FOUND")) throw err;
    }
  }
}

/** A failure after the switch: everything goes back to the source, which was never touched. */
async function returnToSource(move: IServerMove, err: unknown): Promise<void> {
  const lines = err instanceof StartFailed ? err.lines : undefined;
  await save(
    move,
    { step: "returning", ...failureFields(failureOf(err)), ...(lines ? { logLines: lines } : {}) },
    { $unset: { waitingFor: 1 } },
  );
  const fresh = await ServerModel.findById(move.serverId).select("containerId host").lean();
  if (fresh?.containerId && hostIdOf(fresh) === move.to) await save(move, { targetContainerId: fresh.containerId });
  const again = await ServerMoveModel.findById(move._id);
  if (!again || again.driver !== move.driver) throw new Abandoned();
  await finishReturn(again);
}

/** Bytes a move left on the target once its folder was set aside there: the folder and the archive copies. */
async function leftOnTarget(move: IServerMove): Promise<number> {
  const folder = (await hostOf(move.to).transfer.asideSize(move._id.toString()).catch(() => null)) ?? 0;
  return folder + move.backups.filter((b) => b.copied).reduce((sum, b) => sum + (b.size ?? 0), 0);
}

/**
 * Sets the target's folder of a move that goes back aside there, as going
 * back by hand does: it may hold what was played on the target. One that is
 * not there (any more) leaves only the archive copies for the confirmation.
 */
async function setAsideOnTarget(move: IServerMove): Promise<void> {
  try {
    await hostOf(move.to).transfer.setAside(move._id.toString(), targetFolder(move));
  } catch (err) {
    if (!notThere(err)) throw err;
  }
}

async function finishReturn(move: IServerMove): Promise<void> {
  const pending = new Set<MoveCleanup>(move.pending);
  const ref = refOf(move);
  const target = hostOf(move.to);
  const targetGone = await hostRevoked(move.to);

  if (move.startedOnTarget && !targetGone) {
    if (reachable(move.to)) {
      await removeServerContainers(target, ref, move.targetContainerId).catch(() => pending.add("removeTargetContainer"));
    } else {
      pending.add("removeTargetContainer");
    }
  }

  // The record back: the server, with its route or port there, then each
  // archive. The source kept its name for it meanwhile (server-routing).
  const current = await ServerModel.findById(move.serverId).select("route proxySetUp").lean<IServer>();
  const back = onSource(move, current);
  await serverToHost({ _id: move.serverId, "move.id": move._id, ...onHost(move.to) }, move.from, move, {
    set: { status: "stopped", ...back.set },
    unset: { containerId: 1, containerStatus: 1, crash: 1, nodeReports: 1, ...back.unset },
  });
  await switchBackups(move, "back");
  await syncHosts(move);

  // The target's folder: once in place it is set aside there for the
  // confirmation, with the archive copies; before, only the move's own copy
  // is there, and goes.
  let asideOnTarget = move.asideOnTarget;
  let leftBytes = move.leftBytes;
  if (!targetGone) {
    if (move.placed) {
      if (reachable(move.to)) {
        try {
          await setAsideOnTarget(move);
          asideOnTarget = true;
          leftBytes = await leftOnTarget(move);
        } catch {
          pending.add("setAsideOnTarget");
        }
      } else {
        pending.add("setAsideOnTarget");
      }
    } else if (reachable(move.to)) {
      await target.transfer.discardReceived(move._id.toString()).catch(() => pending.add("discardStaging"));
      await removeCopies(move).catch(() => pending.add("removeCopies"));
    } else {
      pending.add("discardStaging");
      if (move.backups.some((b) => b.copied || b.sha256)) pending.add("removeCopies");
    }
  }

  let error = move.error ?? "The move failed";
  let notRestarted = false;
  // Never two of it running: it starts on the source only once it is gone from the target.
  if (move.stoppedByMove) {
    if (pending.has("removeTargetContainer")) {
      pending.add("restartOnSource");
    } else {
      const restarted = await restartOnSource(move);
      if (restarted.owed) pending.add("restartOnSource");
      if (restarted.error) {
        notRestarted = true;
        error += ` (it could not be started again: ${restarted.error})`;
      }
    }
  } else if (!(await hostRevoked(move.from)) && (await putBackNowOrOwe(move))) {
    // Not started again, but its folder back in any case: owed until it is,
    // with the server held meanwhile (HOLDS_MARK).
    pending.add("restoreAsideOnSource");
  }

  await settleKeys(move.serverId, move._id);
  await save(move, {
    state: "failed",
    error,
    notRestarted,
    asideOnTarget,
    ...(leftBytes !== undefined ? { leftBytes } : {}),
    pending: [...pending],
    finishedAt: new Date(),
  });
  if (!HOLDS_MARK.some((p) => pending.has(p))) await clearMark(move);
  syncLater(move.from);
  syncLater(move.to);
  await audit(move, "failed", move.startedBy.toString(), error);
  if (pending.size) scheduleSettle();
}

// ---------------------------------------------------------------------------
// Back to the state before the move
// ---------------------------------------------------------------------------

/**
 * Who may confirm a move or go back, by the rights they hold now (not when
 * the move started): the project's owner or an admin, and for a move of a
 * run of "empty this host" whoever may empty a host (nodes.manage). Who
 * started a move and lost those rights since may not.
 */
async function mayDecide(move: Pick<IServerMove, "projectKey" | "runId">, userId: string): Promise<boolean> {
  const role = await resolveProjectRole(move.projectKey, userId);
  if (role === "owner" || role === "admin") return true;
  return !!move.runId && (await checkPermission(userId, "nodes.manage"));
}

async function latestMove(serverId: string): Promise<IServerMove | null> {
  if (!mongoose.isValidObjectId(serverId)) return null;
  return ServerMoveModel.findOne({ serverId }).sort({ createdAt: -1, _id: -1 });
}

/**
 * "Back to the state before the move" (design 6.7, until confirmed): the
 * server goes back to its source folder; what it has on the target is set
 * aside there and waits for a confirmation. Who may: as for a confirmation
 * (mayDecide).
 */
export async function revertMove(serverId: string, userId: string, body: unknown): Promise<MoveView> {
  await connectDB();
  if (!body || typeof body !== "object" || (body as { understood?: unknown }).understood !== true) {
    throw badRequest("Going back loses everything since the move: say that you understood");
  }
  const move = await latestMove(serverId);
  if (!move || move.state !== "moved") throw new HttpError(409, "There is no move to go back from", MOVE_PENDING);
  if (!(await mayDecide(move, userId))) throw new HttpError(403, "Forbidden");
  if (move.pending.length || !move.asideOnSource) {
    throw new HttpError(409, "The move's cleanup on the source has not ended yet; try again later", MOVE_PENDING);
  }
  if (!reachable(move.from) || !reachable(move.to)) {
    throw new HttpError(503, "Both hosts must be reachable to go back", "HOST_UNREACHABLE");
  }
  if (await BackupModel.exists({ serverId: move.serverId, status: { $in: ["pending", "in_progress"] } })) {
    throw new HttpError(409, "A backup of the server is being made; try again when it has ended", "BACKUP_RUNNING");
  }
  const server = await ServerModel.findById(move.serverId).lean<IServer>();
  if (!server) throw notFound("Server not found");
  // It goes back to what the move says it had on the source (onSource): a
  // name it took on the target since never goes with it. A move from before
  // moves kept its port has nothing to say for one switched to a name since.
  const name = move.previousRoute?.name;
  if (!name && move.previousPort === undefined && server.route) throw routedServerMove();
  const back = name ? undefined : (move.previousPort ?? server.port);
  // A PROXY switch set on the target, or still on in the source's folder (which
  // a deploy on the target did not touch), is turned off by its first deploy on the source.
  if ((server.proxySetUp ?? move.previousProxySetUp) && !(await speaksRouting(move.from))) throw routingNeedsUpdate();
  const now = server.route?.name;
  await withServerNamesLock(move.from, async () => {
    // What it had there may have been given to another server since the move,
    // and the source may route no more.
    if (name) await assertHostRoutes(move.from);
    await assertPortsFree({
      ports: [back, server.rconPort].filter((p): p is number => typeof p === "number"),
      host: move.from,
      exceptServerId: serverId,
    });
    await assertMoveNamesFree(server, move.from, name);
    if (name) {
      await assertRouteRoom(move.from);
      await assertRouteQuota(move.from, move.projectKey, name);
    }
    // The move first: a confirmation at the same moment finds it taken (and
    // a revert finds a confirmation's claim), so no mark is ever left behind.
    // It keeps what the server has on the target, for an admin giving up.
    const claimed = await ServerMoveModel.updateOne(
      { _id: move._id, state: "moved", pending: [] },
      {
        $set: {
          state: "reverting",
          step: "revertStopping",
          driver: moves().driver,
          revertedBy: userId,
          targetPort: server.port,
          ...(now ? { targetRoute: { name: now } } : {}),
        },
        $unset: { error: 1, errorCode: 1, errorParams: 1, ...(now ? {} : { targetRoute: 1 }) },
      },
    );
    if (claimed.modifiedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", MOVE_PENDING);
    const mark = { id: move._id, to: move.from, since: new Date(), ...(name ? { routeName: name } : { port: back }) };
    const unclaim = () =>
      ServerMoveModel.updateOne(
        { _id: move._id, state: "reverting", step: "revertStopping" },
        { $set: { state: "moved", step: "done" }, $unset: { revertedBy: 1, targetRoute: 1, targetPort: 1 } },
      );
    let marked;
    try {
      marked = await ServerModel.updateOne(
        {
          _id: move.serverId,
          move: null,
          restoringSince: null,
          // Switched, renamed or given other ports meanwhile: the claim kept what it had.
          ...keyedAs(server),
          ...(now ? { "route.name": now } : { route: null }),
          status: { $in: ["running", "stopped", "error"] },
          ...onHost(move.to),
        },
        // Its ports on the source again, reserved with the mark.
        { $set: { move: mark }, $addToSet: { portKeys: { $each: markKeys(server, mark) } } },
      );
    } catch (err) {
      await unclaim();
      if (isPortKeyTaken(err)) throw portTakenRefusal(err);
      throw err;
    }
    if (marked.modifiedCount === 0) {
      await unclaim();
      throw new HttpError(
        409,
        "The server cannot go back right now: it is starting, stopping or being restored, or how players reach it changed",
        "SERVER_BUSY",
      );
    }
  });
  syncLater(move.to);
  void drive(move._id.toString());
  return (await viewOf(move._id, userId))!;
}

async function revertStep(move: IServerMove): Promise<void> {
  const id = move._id.toString();
  const actor = (move.revertedBy ?? move.startedBy).toString();
  switch (move.step) {
    case "revertStopping": {
      const server = await ServerModel.findById(move.serverId).select("status").lean();
      if (move.ranAtRevert === undefined) {
        await save(move, { ranAtRevert: server?.status === "running" || server?.status === "starting" });
      }
      await stopForMove(move.serverId.toString(), id, actor);
      await save(move, { step: "revertSwitching" });
      return;
    }
    case "revertSwitching": {
      // What the move says it had on the source; the target's route stays there.
      const current = await ServerModel.findById(move.serverId).select("route proxySetUp").lean<IServer>();
      const back = onSource(move, current);
      await serverToHost({ _id: move.serverId, "move.id": move._id, ...onHost(move.to) }, move.from, move, {
        set: back.set,
        unset: { ...back.unset, nodeReports: 1 },
      });
      await switchBackups(move, "back");
      await syncHosts(move);
      await save(move, { step: "revertRestoring" });
      return;
    }
    case "revertRestoring":
      await hostOf(move.from).transfer.restoreAside(id, move.sourceFolder!);
      await save(move, { step: "revertSettingAside", asideOnSource: false });
      return;
    case "revertSettingAside": {
      const target = hostOf(move.to);
      try {
        await target.transfer.setAside(id, targetFolder(move));
      } catch (err) {
        // The server's own folder, which lost the move's mark: an admin may
        // have it marked again and set aside (markMoveAgain).
        if (isHostError(err) && err.code === "REFUSED" && saysMarkLost(err.message)) {
          throw moveFailure(err.message, MOVE_MARK_MISSING, { host: await hostName(move.to) });
        }
        throw err;
      }
      const folder = (await target.transfer.asideSize(id).catch(() => null)) ?? 0;
      const archives = move.backups.filter((b) => b.copied).reduce((sum, b) => sum + (b.size ?? 0), 0);
      await save(move, { step: "revertStarting", asideOnTarget: true, leftBytes: folder + archives });
      return;
    }
    case "revertStarting": {
      let error: string | undefined;
      if (move.ranAtRevert) {
        try {
          await startForMove(move.serverId.toString(), id, actor);
        } catch (err) {
          if (unreachable(err)) throw err;
          error = `Back on the source, but it could not be started there: ${messageOf(err)}`;
        }
      }
      await settleKeys(move.serverId, move._id);
      await save(
        move,
        {
          state: "reverted",
          step: "done",
          finishedAt: new Date(),
          ...(error ? { error, errorCode: "REVERT_NOT_STARTED", errorParams: null } : {}),
        },
        error ? {} : { $unset: { error: 1, errorCode: 1, errorParams: 1 } },
      );
      await clearMark(move);
      syncLater(move.from);
      await audit(move, "reverted", actor, error, "back");
      return;
    }
    default:
      throw moveFailure(`A revert cannot go on from step ${move.step}`);
  }
}

// ---------------------------------------------------------------------------
// Confirming: the copy left behind is removed
// ---------------------------------------------------------------------------

/** Where the copy a move left behind is: the source after a move, the target after going back. */
export function leftOn(move: Pick<IServerMove, "asideOnTarget" | "from" | "to">): string {
  return move.asideOnTarget ? move.to : move.from;
}

/**
 * Removes what a move left behind, after a user confirmed it (design 6.7
 * step 10): the owner or an admin of the project, or for a move of a run
 * whoever holds nodes.manage (mayDecide).
 */
export async function confirmMove(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move || !awaitsConfirmation(move)) {
    throw new HttpError(409, "There is nothing to confirm: the move is not over or failed", MOVE_PENDING);
  }
  if (!(await mayDecide(move, userId))) throw new HttpError(403, "Forbidden");
  await confirmOne(move, userId);
  void drive(move._id.toString());
  return (await viewOf(move._id, userId))!;
}

/** Starts the removal of one move's copy left behind (the caller checked who may). */
export async function confirmOne(move: IServerMove, userId: string): Promise<void> {
  if (move.pending.length) {
    throw new HttpError(409, "The move's cleanup has not ended yet; try again once the host can be reached", MOVE_PENDING);
  }
  // A revoked host holds nothing left to remove: that is confirmed without it.
  if (!reachable(leftOn(move)) && !(await hostRevoked(leftOn(move)))) {
    throw new HttpError(503, "The host the copy is on cannot be reached right now", "HOST_UNREACHABLE");
  }
  const claimed = await ServerMoveModel.updateOne(
    { _id: move._id, state: move.state, pending: [] },
    {
      $set: { state: "confirming", driver: moves().driver, confirmedBy: userId, confirmedAt: new Date() },
      $unset: { error: 1 },
    },
  );
  if (claimed.modifiedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", MOVE_PENDING);
}

/** The archives of a move on the host its copy was left on that no record refers to: what a confirmation removes. */
async function leftArchives(move: IServerMove, hostId: string): Promise<{ host: string; path: string }[]> {
  const out: { host: string; path: string }[] = [];
  for (const backup of move.backups) {
    if (!backup.copied) continue;
    const [placeHost, placePath] =
      hostId === move.from ? [backup.fromHost, backup.fromPath] : [backup.toHost, backup.toPath];
    // Never an archive a record refers to.
    if (await archiveReferenced(placeHost, placePath)) continue;
    out.push({ host: placeHost, path: placePath });
  }
  return out;
}

/**
 * Takes the move's mark out of the server's folder on the host it runs on
 * now, once the move is confirmed. A host that is away is owed nothing: the
 * mark that stays names a move that is over.
 */
async function unmarkLive(move: IServerMove): Promise<void> {
  const server = await ServerModel.findById(move.serverId).select("host").lean<Pick<IServer, "host">>();
  if (!server) return;
  const hostId = hostIdOf(server);
  if (!reachable(hostId)) {
    console.log(`[move] ${move._id}: its mark stays in the server's folder on ${await hostName(hostId)}, which is away`);
    return;
  }
  await hostOf(hostId)
    .transfer.unmarkServer(move._id.toString(), refOf(move))
    .catch((err) => console.warn(`[move] ${move._id}: its mark could not be taken out of the server's folder:`, messageOf(err)));
}

async function removeLeftCopy(move: IServerMove): Promise<void> {
  const hostId = leftOn(move);
  if (await hostRevoked(hostId)) {
    // Nothing of the panel's is on a revoked node: nothing to remove.
    await save(move, { state: "confirmed", step: "done" }, { $unset: { error: 1, errorCode: 1, errorParams: 1 } });
    await unmarkLive(move);
    return;
  }
  const host = hostOf(hostId);
  try {
    await host.transfer.removeAside(move._id.toString());
  } catch (err) {
    if (!notThere(err)) throw err;
  }
  for (const archive of await leftArchives(move, hostId)) {
    try {
      await host.backups.remove(placeLocation(archive.host, archive.path));
    } catch (err) {
      // Removed by a confirmation a restart came between.
      if (!notThere(err)) throw err;
    }
  }
  await save(move, { state: "confirmed", step: "done" }, { $unset: { error: 1, errorCode: 1, errorParams: 1 } });
  await logAction(move.projectKey, "SERVER_MOVE_SOURCE_DELETED", (move.confirmedBy ?? move.startedBy).toString(), {
    serverId: move.serverId.toString(),
    name: move.serverName,
    host: await hostName(hostId),
    hostId,
    bytes: move.leftBytes ?? null,
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
  await unmarkLive(move);
}

// ---------------------------------------------------------------------------
// Giving up a confirmation or a going back that keeps failing
// ---------------------------------------------------------------------------

export const NOTHING_TO_GIVE_UP = "NOTHING_TO_GIVE_UP";

const NO_REASON = { error: 1, errorCode: 1, errorParams: 1 } as const;

/**
 * The driver of a move an admin gives up (giveUpMove): it is never taken over
 * (settleMoves), so nothing drives it on between the give-up's decision and
 * the move's end. One cut by a panel restart stays as it stood, and is given
 * up again.
 */
const GIVING_UP = "given-up-";

function beingGivenUp(move: Pick<IServerMove, "driver">): boolean {
  return !!move.driver?.startsWith(GIVING_UP);
}

/**
 * An admin's way out (nodes.manage) for a confirmation or a going back that
 * keeps failing: the move stops being tried, and stops counting as under
 * way. A confirmation ends as confirmed with what is left listed for the
 * admin to remove by hand; a going back ends where it stood: before the
 * switch back the server stays on the target (as moved), after it on the
 * source (as reverted). Nothing is removed.
 */
export async function giveUpMove(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  if (!(await checkPermission(userId, "nodes.manage"))) throw new HttpError(403, "Forbidden");
  const move = await latestMove(serverId);
  if (!move || (move.state !== "reverting" && move.state !== "confirming") || !move.error) {
    throw new HttpError(409, "There is no confirmation or going back that keeps failing", NOTHING_TO_GIVE_UP);
  }
  // Taken from whoever drives it: a loop that wakes up meanwhile writes nothing
  // (save), and the settling never takes it over (GIVING_UP).
  const token = `${GIVING_UP}${randomUUID()}`;
  const taken = await ServerMoveModel.findOneAndUpdate(
    { _id: move._id, state: move.state, step: move.step, error: { $exists: true } },
    { $set: { driver: token } },
    { new: true },
  );
  if (!taken) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
  // A try this process runs meanwhile (the settling's) ends first: what it did
  // on a host is undone below, not after; it writes nothing to the move (save).
  await moves()
    .driving.get(taken._id.toString())
    ?.catch(() => {});

  const id = taken._id.toString();
  const end = { givenUpBy: userId, finishedAt: new Date(), driver: moves().driver };
  /** Writes the move's end while this give-up holds it (another give-up that took it over ends it). */
  const endAs = async (set: Record<string, unknown>, unset?: Record<string, 1>) => {
    await settleKeys(taken.serverId, taken._id);
    const ended = await ServerMoveModel.updateOne(
      { _id: taken._id, driver: token },
      { $set: { ...end, ...set }, ...(unset ? { $unset: unset } : {}) },
    );
    if (ended.matchedCount === 0) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_GIVE_UP);
  };
  let backOnTarget = false;
  let backOnSource = false;
  if (taken.state === "confirming") {
    const hostId = leftOn(taken);
    let folder: string | null = `.aethera-left-${id}`;
    if (reachable(hostId)) {
      const size = await hostOf(hostId).transfer.asideSize(id).catch(() => undefined);
      if (size === null) folder = null;
    }
    const archives = (await leftArchives(taken, hostId)).map((a) => a.path);
    await endAs({ state: "confirmed", step: "done", givenUp: { host: hostId, folder, archives } }, NO_REASON);
  } else if (["revertStopping", "revertSwitching", "revertRestoring"].includes(taken.step)) {
    // Not back on the source yet: it stays on the target, as after the move.
    if (taken.step === "revertRestoring" && taken.sourceFolder && reachable(taken.from)) {
      await hostOf(taken.from)
        .transfer.setAside(id, taken.sourceFolder)
        .catch((err) => console.warn(`[move] ${id}: the source's folder could not be set aside again:`, messageOf(err)));
    }
    // With what it had there when going back began (the target kept its name).
    const current = await ServerModel.findById(taken.serverId).select("route").lean<IServer>();
    const there = againOnTarget(taken, current);
    await serverToHost({ _id: taken.serverId, "move.id": taken._id, ...onHost(taken.from) }, taken.to, taken, {
      set: there.set,
      unset: { ...there.unset, nodeReports: 1 },
    });
    // Back on the target: the name it was to have on the source is held for its project.
    await holdMoveNames(taken);
    await switchBackups(taken, "forward");
    // The move stands: why going back failed is no reason shown for it (the
    // audit keeps it). Ended before the routes are sent, which may be slow.
    await endAs({ state: "moved", step: "done" }, NO_REASON);
    backOnTarget = true;
  } else {
    // On its source again: it stays there; what the target has is left where it is.
    const aside = taken.asideOnTarget;
    // The name it had on the target is held for its project.
    await holdMoveNames(taken);
    await endAs({
      state: "reverted",
      step: "done",
      asideOnTarget: true,
      error: "An admin gave the move up before going back ended",
      errorCode: "MOVE_GIVEN_UP",
      errorParams: null,
      ...(aside ? {} : { givenUp: { host: taken.to, folder: targetFolder(taken), archives: [] } }),
    });
    backOnSource = true;
  }
  await clearMark(taken);
  // After the end: a failure is logged, and the minute's rebuild of the routes sends them again.
  if (backOnTarget) await syncHosts(taken);
  syncLater(taken.from);
  syncLater(taken.to);
  // Ended as it was before going back, or back on the source: only the latter changed its address.
  await audit(taken, "givenUp", userId, taken.error, backOnSource ? "back" : undefined);
  return (await viewOf(taken._id, userId))!;
}

// ---------------------------------------------------------------------------
// A going back whose folder on the target lost the move's mark
// ---------------------------------------------------------------------------

export const MOVE_MARK_MISSING = "MOVE_MARK_MISSING";
export const NOTHING_TO_MARK = "NOTHING_TO_MARK";

function waitsForMark(move: Pick<IServerMove, "state" | "step" | "errorCode">): boolean {
  return move.state === "reverting" && move.step === "revertSettingAside" && move.errorCode === MOVE_MARK_MISSING;
}

/**
 * An admin's way on (nodes.manage) for a going back that stopped because the
 * server's folder on the target lost the move's mark (MOVE_MARK_MISSING):
 * the folder is marked for the move again, and going back goes on, which
 * sets it aside there for the confirmation.
 */
export async function markMoveAgain(serverId: string, userId: string): Promise<MoveView> {
  await connectDB();
  if (!(await checkPermission(userId, "nodes.manage"))) throw new HttpError(403, "Forbidden");
  const move = await latestMove(serverId);
  if (!move || !waitsForMark(move)) {
    throw new HttpError(409, "There is no going back that waits for the folder's mark", NOTHING_TO_MARK);
  }
  assertReachable(move.to);
  // Driven on by this process: a loop of another that wakes up meanwhile writes nothing (save).
  const driver = moves().driver;
  const taken = await ServerMoveModel.findOneAndUpdate(
    { _id: move._id, state: "reverting", step: "revertSettingAside", errorCode: MOVE_MARK_MISSING },
    { $set: { driver } },
    { returnDocument: "after" },
  );
  if (!taken) throw new HttpError(409, "The move changed meanwhile; try again", NOTHING_TO_MARK);
  const id = taken._id.toString();
  await hostOf(taken.to).transfer.markServer(id, refOf(taken));
  // Going back goes on: the reason it stopped for is gone.
  await ServerMoveModel.updateOne({ _id: taken._id, driver, step: "revertSettingAside" }, { $unset: NO_REASON });
  const host = await hostName(taken.to);
  console.log(`[move] ${id}: the server's folder on ${host} was marked again by ${userId}`);
  // The admin vouched that the folder is the server's own: written down.
  await logAction(taken.projectKey, "SERVER_MOVE_MARKED_AGAIN", userId, {
    serverId: taken.serverId.toString(),
    name: taken.serverName,
    host,
    hostId: taken.to,
    moveId: id,
  }).catch((err) => console.error("[move] Could not write the audit log:", err));
  // After a try that runs now, if any: the next one finds the mark.
  void (moves().driving.get(id) ?? Promise.resolve()).then(() => drive(id));
  return (await viewOf(taken._id, userId))!;
}

// ---------------------------------------------------------------------------
// After a restart, and when a host is back
// ---------------------------------------------------------------------------

async function runPending(move: IServerMove): Promise<void> {
  const pending = new Set<MoveCleanup>(move.pending);
  const ref = refOf(move);
  const id = move._id.toString();
  const tryOn = async (cleanup: MoveCleanup, hostId: string, work: () => Promise<unknown>) => {
    if (!pending.has(cleanup) || !reachable(hostId)) return;
    try {
      await work();
      pending.delete(cleanup);
    } catch (err) {
      console.warn(`[move] ${id}: ${cleanup} on ${hostId} failed:`, messageOf(err));
    }
  };
  // A node that was revoked holds nothing of the panel's any more, and
  // starts nothing: what is owed to it is dropped.
  if (await hostRevoked(move.to)) {
    for (const cleanup of ["discardStaging", "setAsideOnTarget", "removeCopies", "removeTargetContainer"] as const) {
      pending.delete(cleanup);
    }
  }
  if (await hostRevoked(move.from)) {
    for (const cleanup of ["setAside", "restartOnSource", "restoreAsideOnSource"] as const) pending.delete(cleanup);
  }
  await tryOn("removeTargetContainer", move.to, () =>
    removeServerContainers(hostOf(move.to), ref, move.targetContainerId),
  );
  await tryOn("discardStaging", move.to, () => hostOf(move.to).transfer.discardReceived(id));
  let asideOnTarget = move.asideOnTarget;
  let leftBytes = move.leftBytes;
  await tryOn("setAsideOnTarget", move.to, async () => {
    await setAsideOnTarget(move);
    asideOnTarget = true;
    leftBytes = await leftOnTarget(move);
  });
  await tryOn("removeCopies", move.to, () => removeCopies(move));
  let notRestarted = move.notRestarted ?? false;
  if (pending.has("restartOnSource") && !pending.has("removeTargetContainer") && reachable(move.from)) {
    const restarted = await restartOnSource(move);
    if (!restarted.owed) pending.delete("restartOnSource");
    if (restarted.error) {
      notRestarted = true;
      console.warn(`[move] ${id}: the server could not be started again: ${restarted.error}`);
    }
  }
  let aside = move.asideOnSource;
  await tryOn("restoreAsideOnSource", move.from, async () => {
    try {
      await putBackAside(move);
    } catch (err) {
      // Nothing of it there to put back: nothing is owed any more.
      if (!(err instanceof MoveError)) throw err;
    }
    aside = false;
  });
  await tryOn("setAside", move.from, async () => {
    await hostOf(move.from).transfer.setAside(id, move.sourceFolder!);
    aside = true;
  });

  await ServerMoveModel.updateOne(
    { _id: move._id },
    {
      $set: {
        pending: [...pending],
        asideOnSource: aside,
        asideOnTarget,
        notRestarted,
        ...(leftBytes !== undefined ? { leftBytes } : {}),
      },
    },
  );
  if (!HOLDS_MARK.some((p) => pending.has(p))) await clearMark(move);
}

/**
 * Brings every move to a known state: one a restarted panel finds under way
 * fails (before the switch) or is carried on (after it); cleanups that wait
 * for a host are done once it can be reached. Says whether anything still
 * waits.
 */
export function settleMoves(): Promise<boolean> {
  const s = moves();
  // Asked for while a pass runs (a node that connected, the timer): one more
  // pass once it has ended, shared by all who asked meanwhile. The running one
  // may have passed what was asked for already (a host it found away), and
  // would leave it to the next round of the timer.
  if (s.settling) {
    const next = () => {
      s.settleNext = null;
      return settleMoves();
    };
    return (s.settleNext ??= s.settling.then(next, next));
  }
  s.settling = settleAll().finally(() => {
    s.settling = null;
  });
  return s.settling;
}

async function settleAll(): Promise<boolean> {
  await connectDB();
  const s = moves();
  const work: Promise<unknown>[] = [];

  const active = await ServerMoveModel.find({ state: { $in: ACTIVE } });
  for (const move of active) {
    const id = move._id.toString();
    if (move.driver === s.driver && s.driving.has(id)) continue;
    // An admin gives it up: driven on, it would undo what the give-up decided.
    if (beingGivenUp(move)) continue;
    const taken = await ServerMoveModel.updateOne(
      { _id: move._id, driver: move.driver ?? null, state: move.state },
      { $set: { driver: s.driver } },
    );
    // Matched, not modified: one this process drove and stopped driving
    // (waiting for a host, a failed confirmation) is driven again too.
    if (taken.matchedCount === 0) continue;
    const mine = (await ServerMoveModel.findById(move._id))!;
    const interrupted = move.driver !== s.driver;
    if (
      interrupted &&
      mine.state === "moving" &&
      (PRE_SWITCH.includes(mine.step) || (mine.step === "switching" && !(await switched(mine))))
    ) {
      work.push(
        failBeforeSwitch(mine, moveFailure("The panel restarted during the move", "PANEL_RESTARTED")).catch((err) =>
          console.error(`[move] ${id}: ending an interrupted move failed:`, err),
        ),
      );
    } else {
      work.push(drive(id));
    }
  }
  await Promise.all(work);

  for (const move of await ServerMoveModel.find({ pending: { $ne: [] }, state: { $nin: ACTIVE } })) {
    await runPending(move).catch((err) => console.error(`[move] ${move._id}: a cleanup failed:`, err));
  }

  // A copy left on a node that was revoked since: nothing is left to remove,
  // nor to go back to.
  for (const move of await ServerMoveModel.find({ ...AWAITING, pending: [] })) {
    if (!(await hostRevoked(leftOn(move)))) continue;
    const confirmed = await ServerMoveModel.updateOne(
      { _id: move._id, state: move.state, pending: [] },
      { $set: { state: "confirmed", step: "done", confirmedAt: new Date() } },
    );
    if (confirmed.modifiedCount) {
      console.log(`[move] ${move._id}: its copy was on a revoked node; nothing is left to remove`);
      await unmarkLive(move);
    }
  }

  // A mark whose move is over (a panel that stopped between the two writes).
  const marked = await ServerModel.find({ move: { $ne: null } }).select("move").lean<IServer[]>();
  for (const server of marked) {
    const move = await ServerMoveModel.findById(server.move!.id).select("state pending").lean<IServerMove>();
    const over = !move || !(ACTIVE as readonly string[]).includes(move.state);
    if (over && !HOLDS_MARK.some((p) => move?.pending.includes(p))) {
      await unmark(server._id, server.move!.id);
    }
  }

  return (
    (await ServerMoveModel.exists({ pending: { $ne: [] } })) !== null ||
    (await ServerMoveModel.exists({ state: { $in: ["reverting", "confirming"] }, error: { $exists: true } })) !== null ||
    (await ServerMoveModel.find({ state: "moving" }).select("_id").lean()).some(
      (m) => !s.driving.has(m._id.toString()),
    )
  );
}

function scheduleSettle(): void {
  const s = moves();
  if (s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = null;
    void settleMoves()
      .then((open) => {
        if (open) scheduleSettle();
      })
      .catch((err) => console.error("[move] Settling moves failed:", err));
  }, moveTiming.retryMs);
  s.timer.unref?.();
}

/** At the panel's start: moves are settled now, whenever a node connects, and while anything waits. */
export function watchMoves(): void {
  const s = moves();
  if (!s.watching) {
    s.watching = true;
    onNodeConnected(() =>
      settleMoves()
        .then((open) => {
          if (open) scheduleSettle();
        })
        .catch((err) => console.error("[move] Settling moves failed:", err)),
    );
  }
  void settleMoves()
    .then((open) => {
      if (open) scheduleSettle();
    })
    .catch((err) => console.error("[move] Settling moves failed:", err));
}

// ---------------------------------------------------------------------------
// What others ask
// ---------------------------------------------------------------------------

/** Moves (and runs of "empty this host") under way: the self-update waits for them. */
export async function activeMoveCount(): Promise<number> {
  await connectDB();
  const [moving, runs] = await Promise.all([
    ServerMoveModel.countDocuments(MOVES_IN_FLIGHT),
    HostEmptyRunModel.countDocuments({ state: { $in: ["running", "stopping", "confirming"] } }),
  ]);
  return moving + runs;
}

/**
 * Leftovers of moves that wait for a confirmation or a cleanup: copies left
 * behind on a host, and archives of deleted servers a run moved (for the
 * panel move's checks).
 */
export async function movesAwaitingConfirmation(): Promise<number> {
  await connectDB();
  // A run of a node that was revoked (or removed) since has nothing left there to remove.
  const revoked = (await NodeModel.find({ state: { $in: ["revoked", "removed"] } }).select("_id").lean()).map((n) =>
    n._id.toString(),
  );
  const [moves, runs] = await Promise.all([
    ServerMoveModel.countDocuments({
      $or: [{ state: "confirming" }, ...AWAITING.$or, { pending: { $ne: [] } }],
    }),
    HostEmptyRunModel.countDocuments({
      from: { $nin: revoked },
      state: { $in: ["stopped", "done", "interrupted", "confirming"] },
      items: { $elemMatch: { kind: "backup", state: "moved", removed: { $ne: true } } },
    }),
  ]);
  return moves + runs;
}

async function hostView(id: string): Promise<MoveHostView> {
  if (id === LOCAL_HOST_ID) return { id, name: null, online: true };
  const node = await NodeModel.findById(id).select("name").lean<{ name?: string }>();
  return { id, name: node?.name ?? null, online: isOnline(id) };
}

const FAILED_SHOWN_MS = 24 * 60 * 60_000;

/** How players reach a server on a host: by its name there, or by a port of its own; null: not known yet. */
type Reach = { port: number; route?: { name: string } | null } | null;

async function addressOn(hostId: string, reach: Reach): Promise<string | null> {
  if (!reach) return null;
  const [playersDomain, address] = await Promise.all([playersDomainOf(hostId), hostAddressOf(hostId)]);
  return serverAddress(reach, { address, playersDomain });
}

/** What players type before a move, on its source (`before`), and after it, on its target (`after`). */
async function addressesOf(from: string, to: string, before: Reach, after: Reach): Promise<MoveAddressView> {
  const [was, will] = await Promise.all([addressOn(from, before), addressOn(to, after)]);
  return { before: was, after: will };
}

/** How players reach the server as its move's record says: on the source before it, on the target after it. */
async function reachesOf(move: IServerMove): Promise<{ before: Reach; after: Reach }> {
  // A move from before moves kept the server's port: its port now.
  const own =
    move.previousPort ??
    (await ServerModel.findById(move.serverId).select("port").lean<{ port: number }>())?.port ??
    null;
  const before: Reach = move.previousRoute
    ? { port: ROUTER_PORT, route: move.previousRoute }
    : own === null
      ? null
      : { port: own };
  const port = move.port ?? own;
  const after: Reach = move.route ? { port: ROUTER_PORT, route: move.route } : port === null ? null : { port };
  return { before, after };
}

/**
 * What players typed before a move ended and type after it: from the source
 * to the target (`there`), or for a going back from what the server had on the
 * target when it began (its name or port there since) to the source (`back`).
 */
async function addressChange(move: IServerMove, went: "there" | "back"): Promise<MoveAddressView> {
  const { before, after } = await reachesOf(move);
  if (went === "there") return addressesOf(move.from, move.to, before, after);
  const onTarget: Reach = move.targetRoute
    ? { port: ROUTER_PORT, route: move.targetRoute }
    : move.targetPort !== undefined
      ? { port: move.targetPort }
      : after;
  const [was, will] = await Promise.all([addressOn(move.to, onTarget), addressOn(move.from, before)]);
  return { before: was, after: will };
}

/** A move's addresses and target as its record says: what the server had, and what it gets. */
async function reachOf(move: IServerMove): Promise<Pick<MoveView, "address" | "target">> {
  const { before, after } = await reachesOf(move);
  const [address, routing, nameTaken] = await Promise.all([
    addressesOf(move.from, move.to, before, after),
    hostRouting(move.to),
    move.route
      ? isRouteNameFree(move.to, move.route.name, move.serverId.toString(), move.projectKey).then((free) => !free)
      : false,
  ]);
  return { address, target: { routing, nameTaken } };
}

async function viewOf(moveId: mongoose.Types.ObjectId | string, userId: string): Promise<MoveView | null> {
  const move = await ServerMoveModel.findById(moveId).lean<IServerMove>();
  if (!move) return null;
  const [from, to] = await Promise.all([hostView(move.from), hostView(move.to)]);
  const waiting = awaitsConfirmation(move);
  const may = await mayDecide(move, userId);
  const stuck = (move.state === "reverting" || move.state === "confirming") && !!move.error;
  const left =
    waiting || move.state === "confirming"
      ? {
          host: leftOn(move) === move.from ? from : to,
          bytes: move.leftBytes ?? null,
          backups: move.backups.filter((b) => b.copied).length,
        }
      : null;
  return {
    id: move._id.toString(),
    state: move.state,
    step: move.step,
    from,
    to,
    wasRunning: move.wasRunning,
    ...(move.port ? { port: move.port } : {}),
    startedAt: move.createdAt.toISOString(),
    finishedAt: move.finishedAt?.toISOString() ?? null,
    error: move.error ?? null,
    errorCode: move.errorCode ?? (move.error ? MOVE_FAILED : null),
    errorParams: move.errorParams ?? null,
    notRestarted: move.notRestarted ?? false,
    waitingFor: move.state === "moving" && move.waitingFor ? await hostView(move.waitingFor) : null,
    logLines: move.logLines ?? [],
    left,
    pending: move.pending,
    canConfirm: waiting && may && move.pending.length === 0 && (leftOn(move) === move.from ? from : to).online,
    canRevert: move.state === "moved" && may && move.pending.length === 0 && move.asideOnSource && from.online && to.online,
    canGiveUp: stuck && (await checkPermission(userId, "nodes.manage")),
    canMarkAgain: waitsForMark(move) && to.online && (await checkPermission(userId, "nodes.manage")),
    givenUp: move.givenUp
      ? { host: await hostView(move.givenUp.host), folder: move.givenUp.folder ?? null, archives: move.givenUp.archives }
      : null,
    runId: move.runId?.toString() ?? null,
    ...(await reachOf(move)),
  };
}

const GIVEN_UP_SHOWN_MS = 7 * 24 * 60 * 60_000;

/** The server's latest move as its page shows it; null when there is none worth showing. */
export async function moveView(serverId: string, userId: string): Promise<MoveView | null> {
  await connectDB();
  const move = await latestMove(serverId);
  if (!move) return null;
  if (move.state === "confirmed") {
    // A given-up confirmation shows what it left, for a while.
    const at = move.finishedAt ?? move.updatedAt;
    if (!move.givenUp || !at || Date.now() - at.getTime() > GIVEN_UP_SHOWN_MS) return null;
  }
  if (
    move.state === "failed" &&
    !move.pending.length &&
    !move.asideOnTarget &&
    move.finishedAt &&
    Date.now() - move.finishedAt.getTime() > FAILED_SHOWN_MS
  ) {
    return null;
  }
  return viewOf(move._id, userId);
}
