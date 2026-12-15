import "server-only";

import path from "node:path";
import { BackupModel } from "@/lib/db/models/backup";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { MOVES_PER_NODE, ServerMoveModel, type IMoveBackup, type IServerMove } from "@/lib/db/models/server-move";
import { HttpError } from "@/lib/api/errors";
import type { FolderListing, Host, TransferFor } from "@/host/types";
import { getLocalHost, LOCAL_HOST_ID, placeLocation, recordPath } from "@/lib/hosts";
import { settleKeys } from "@/lib/services/port-reservations";
import { startForMove, stopForMove } from "@/lib/services/server.service";
import { writesSettled } from "@/lib/services/server-move-gate";
import { syncServerStatus } from "@/lib/docker/status-sync";
import { archiveToCopy, passArchive, passFolder, sameArchive } from "@/lib/moves/pass-through";
import { copiedBytes, moveTiming, HOLDS_SLOT, moves, sleep } from "./state";
import {
  MoveError,
  moveFailure,
  StartFailed,
  unreachable,
  notThere,
  messageOf,
  NOT_ENOUGH_DISK,
  MOVE_VERIFY_FAILED,
} from "./failures";
import { hostOf, reachable, hostIdOf, assertReachable, serverToHost, refOf, syncLater, switchBackups } from "./hosts";
import { onTarget, portsAfter, syncHosts } from "./routing";
import { save, clearMark, audit, markedOn } from "./record";
import { switched } from "./drive";
import { scheduleSettle } from "./settle";

/** The steps of a move, from its turn to the source's folder set aside (design 6.7, steps 1 to 9). */

/** What a Minecraft server logs once it is up. */
const READY_LINE = /\bDone \(\d+(?:[.,]\d+)?s\)!/;

const LOG_LINES_KEPT = 30;

const PANEL_WORK: TransferFor = { panelWork: true };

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

export async function stepQueue(move: IServerMove): Promise<void> {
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

export async function stepStop(move: IServerMove): Promise<void> {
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
      // A record from before sizes were kept says 0 (or nothing): learned at its copy.
      ...(typeof backup.size === "number" && backup.size > 0 ? { size: backup.size } : {}),
      copied: false,
    });
  }
  return planned;
}

export async function stepList(move: IServerMove): Promise<void> {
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

/**
 * Counts what of a move's copy passes, from `start` bytes on, for its page
 * (MoveView.copy). What the page shows never goes back: a copy that starts
 * again from an earlier point shows what it had until it passes it.
 */
function counting(move: IServerMove, start: number): (bytes: number) => void {
  const id = move._id.toString();
  const copied = copiedBytes();
  let now = start;
  const show = () => copied.set(id, Math.max(copied.get(id) ?? 0, now));
  show();
  return (bytes) => {
    now += bytes;
    show();
  };
}

export async function stepCopy(move: IServerMove): Promise<void> {
  const listing = move.listing!;
  const sent = await hostOf(move.from).transfer.sendServer(refOf(move), PANEL_WORK);
  // Read as it passes: what the target will say it got is not taken on its
  // word alone, and what the source sends must be what it listed.
  const passing = passFolder(sent.stream, counting(move, 0));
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

export async function stepVerify(move: IServerMove): Promise<void> {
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

export async function stepBackups(move: IServerMove): Promise<void> {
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
    // Known now (a record from before sizes were kept had none): the next ones count from it.
    move.backups[i].size = sum.size;
    const opened = await source.backups.open(from, PANEL_WORK);
    // Hashed as it passes: the target's checksum alone is not taken on its word.
    // Those before it are copied (one after another, in order).
    const before = move.backups.slice(0, i).reduce((all, b) => all + (b.size ?? 0), 0);
    const passing = passArchive(opened.stream, counting(move, (move.listing?.bytes ?? 0) + before));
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

export async function stepSwitch(move: IServerMove): Promise<void> {
  const server = await ServerModel.findById(move.serverId).select("host move route port rconPort").lean<IServer>();
  if (!server?.move || !server.move.id.equals(move._id)) {
    throw moveFailure("The server is no longer marked for this move", "MOVE_MARK_LOST");
  }
  if (hostIdOf(server) === move.from) {
    // The one write everything else follows: from here on the server is on
    // the target, with its route there (or a port of its own there), and the
    // ports it publishes there reserved (held with the mark already, unless
    // they were given free for an end that was not written: one another
    // server took meanwhile fails the move here, before the switch).
    const there = onTarget(move, server);
    await serverToHost(
      markedOn(move, move.from),
      move.to,
      move,
      { set: there.set, unset: { ...there.unset, nodeReports: 1 } },
      { list: portsAfter(server, there), taken: "refuse" },
    );
    if (!(await switched(move))) throw moveFailure("The server's record could not be switched", "MOVE_SWITCH_FAILED");
  }
  await switchBackups(move, "forward");
  // The source's router drops its name, the target's takes it (made live by its start there).
  await syncHosts(move);
  await save(move, { step: "switched" });
}

// --- 8: place ----------------------------------------------------------------

export async function stepPlace(move: IServerMove): Promise<void> {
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

export async function stepStart(move: IServerMove): Promise<void> {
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
export async function stepStarted(move: IServerMove): Promise<void> {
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

export async function stepSetAside(move: IServerMove): Promise<void> {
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
