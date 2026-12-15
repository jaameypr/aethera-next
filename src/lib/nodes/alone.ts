import "server-only";

import { connectDB } from "@/lib/db/connection";
import { NodeModel } from "@/lib/db/models/node";
import { ProjectModel } from "@/lib/db/models/project";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS } from "@/host/rules/crash";
import type { AloneItem } from "@/host/protocol/reports";
import { describeExit } from "@/lib/docker/server-state";
import { isLifecycleOpActive } from "@/lib/docker/lifecycle-ops";
import { sendServerEventToDiscordModule } from "@/lib/services/discord-module.service";
import { logAction } from "@/lib/services/project.service";
import { leaveNodeListSoon } from "./leave-list";
import { sendOrder } from "./outbox";
import { isOnline } from "./presence";

/**
 * What a node does without the panel (design 6.6), on the panel's side: the
 * list it acts on, sent when it changes, and what it reports it did.
 */

export interface NodeAutonomyList {
  crash: { limit: number; gapMs: number };
  servers: { projectKey: string; identifier: string }[];
}

interface State {
  /** Per node, the list it was last sent (as JSON). */
  sent: Map<string, string>;
  /** Report items taken lately: one the runner sends again is not looked at twice. */
  taken: Set<string>;
  /** Per node, the session whose report started its servers after a boot. */
  bootedIn: Map<string, string>;
  /** Per node, its list's sends: one at a time (syncAutonomy). */
  turns: Map<string, Turn>;
}

interface Turn {
  tail: Promise<void>;
  waiting: Promise<void> | null;
  /** Whether the waiting send goes out even if the list did not change. */
  force: boolean;
}

declare global {
  var aetheraNodeAlone: State | undefined;
}

function state(): State {
  const s = (globalThis.aetheraNodeAlone ??= {
    sent: new Map(),
    taken: new Set(),
    bootedIn: new Map(),
    turns: new Map(),
  });
  s.bootedIn ??= new Map();
  s.turns ??= new Map();
  return s;
}

const TAKEN_KEPT = 2000;
/** Report ids kept on a server: far more than one node's crashes of it between two reports. */
const REPORTS_KEPT_PER_SERVER = 20;

/**
 * The servers on a node that start with the host (not those stopped for an
 * error: those wait for a user), and the crash rule.
 */
export async function autonomyList(nodeId: string): Promise<NodeAutonomyList> {
  await connectDB();
  // Not one that is on its way to another host: the move starts it where it lands.
  const servers = await ServerModel.find({ host: nodeId, startOnBoot: true, status: { $ne: "error" }, move: null })
    .sort({ createdAt: 1 })
    .select("projectKey identifier")
    .lean<Pick<IServer, "projectKey" | "identifier">[]>();
  return {
    crash: { limit: CRASH_LOOP_LIMIT, gapMs: CRASH_STREAK_GAP_MS },
    servers: servers.slice(0, 1000).map((s) => ({ projectKey: s.projectKey, identifier: s.identifier })),
  };
}

/**
 * Sends a node its list if it changed since it was last sent (or `force`).
 *
 * One send of a node's list at a time, read and sent in one turn (#121): of
 * two that each read the list and then sent it, the older list could reach
 * the node after the newer one. Calls while one runs are one send after it
 * (forced if any of them was): it reads the list after each of them was
 * made, so it sends what each would have sent.
 */
export function syncAutonomy(nodeId: string, force = false): Promise<void> {
  const turns = state().turns;
  const turn = turns.get(nodeId) ?? { tail: Promise.resolve(), waiting: null, force: false };
  if (force) turn.force = true;
  if (turn.waiting) return turn.waiting;
  const run = turn.tail.then(() => {
    turn.waiting = null;
    const forced = turn.force;
    turn.force = false;
    return syncAutonomyNow(nodeId, forced);
  });
  turn.waiting = run;
  const tail = run.catch(() => {});
  turn.tail = tail;
  turns.set(nodeId, turn);
  void tail.then(() => {
    if (turn.tail === tail && turns.get(nodeId) === turn) turns.delete(nodeId);
  });
  return run;
}

async function syncAutonomyNow(nodeId: string, force: boolean): Promise<void> {
  if (!isOnline(nodeId)) return;
  const list = await autonomyList(nodeId);
  const json = JSON.stringify(list);
  if (!force && state().sent.get(nodeId) === json) return;
  try {
    await sendOrder(nodeId, "node.autonomy", { list });
  } catch (err) {
    // Whether the node has it is not known: the next sync sends it, changed
    // or not (a forced send at a connect that failed included).
    state().sent.delete(nodeId);
    throw err;
  }
  state().sent.set(nodeId, json);
}

/**
 * A server of a node that went to "error" with its container kept: its node
 * gets its list without it now, not at the next list sync up to a minute
 * later, so a boot in between does not start that container (#121). Nothing
 * for a server of this machine, nor of a node that is away: that one gets its
 * list when it connects. Never throws. Asked for through leave-list's
 * leaveNodeListSoon, never waited for.
 */
export async function leaveNodeList(server: { host?: string | null }): Promise<void> {
  const nodeId = server.host;
  if (!nodeId || !isOnline(nodeId)) return;
  await syncAutonomy(nodeId).catch((err) => console.warn(`[nodes] Sending node ${nodeId} its list failed:`, err));
}

/** Forgets what a node was sent: it is sent again. */
export function forgetAutonomy(nodeId?: string): void {
  if (nodeId) state().sent.delete(nodeId);
  else state().sent.clear();
}

async function serverOf(nodeId: string, item: { server: { projectKey: string; identifier: string } }) {
  return ServerModel.findOne({
    host: nodeId,
    projectKey: item.server.projectKey,
    identifier: item.server.identifier,
  }).lean<IServer>();
}

async function ownerOf(projectKey: string): Promise<string | null> {
  const project = await ProjectModel.findOne({ key: projectKey }).select("owner").lean();
  return project?.owner ? project.owner.toString() : null;
}

/** A time from the node's clock, never later than the panel's. */
const nodeTime = (at: number) => new Date(Math.min(at, Date.now()));

async function crashStopped(
  nodeId: string,
  nodeName: string,
  item: Extract<AloneItem, { type: "crash-stopped" }>,
): Promise<void> {
  const server = await serverOf(nodeId, item);
  if (!server) return;
  // The server got another container since: this is about the old one.
  if (server.containerId && server.containerId !== item.containerId) return;
  if (isLifecycleOpActive(server._id.toString())) return;

  const reason = describeExit(item.exitCode, item.oom);
  const at = nodeTime(item.at);
  // After the comparison: only a server whose container the node has
  // stopped (stored stopped or error), never one that runs again. Once per
  // report id, kept on the server, so a report sent again after the panel
  // restarted is not taken twice; and never over the record of a crash at
  // the same time or later.
  const changed = await ServerModel.findOneAndUpdate(
    {
      _id: server._id,
      status: { $in: ["stopped", "error"] },
      nodeReports: { $ne: item.id },
      $or: [{ crash: null }, { "crash.halted": { $ne: true } }, { "crash.lastAt": { $lt: at } }],
    },
    {
      $set: {
        status: "error",
        containerStatus: `${reason}, ${item.count} times in a row — stopped by the node`,
        crash: {
          count: item.count,
          firstAt: nodeTime(item.firstAt),
          lastAt: at,
          lastExitCode: item.exitCode,
          halted: true,
        },
      },
      $push: { nodeReports: { $each: [item.id], $slice: -REPORTS_KEPT_PER_SERVER } },
    },
  );
  if (!changed) return;
  // The report's compare may have sent the node a list that still held the
  // server (stored stopped then): one without it now (#121).
  leaveNodeListSoon({ host: nodeId });

  const what = item.oom ? "ran out of memory" : "crashed";
  void sendServerEventToDiscordModule(
    server._id.toString(),
    "SERVER_ERROR",
    server.name,
    `Server ${what} ${item.count} times in a row (exit code: ${item.exitCode}) and was stopped by its node ` +
      "while the panel could not reach it. Check the console log, then start it again.",
  );
  const owner = await ownerOf(server.projectKey);
  if (owner) {
    await logAction(server.projectKey, "SERVER_HALTED_BY_NODE", owner, {
      serverId: server._id.toString(),
      serverName: server.name,
      nodeName,
      count: item.count,
    });
  }
}

/**
 * A server stopped from inside it (a /stop in the game) that its node kept
 * stopped while the panel could not reach it, as the panel itself keeps such
 * a server: stopped, not in error (the node's own stop may have ended with a
 * kill, which the compare took for a crash). Only after the compare, for the
 * container the node stopped, and never over a crash recorded after it.
 * "later" while a start, stop or the like of the server runs: the report is
 * not taken then, and the runner sends it again.
 */
async function cleanStopped(
  nodeId: string,
  nodeName: string,
  item: Extract<AloneItem, { type: "clean-stopped" }>,
): Promise<"later" | void> {
  const server = await serverOf(nodeId, item);
  if (!server) return;
  if (isLifecycleOpActive(server._id.toString())) return "later";

  const at = nodeTime(item.at);
  // Once per report id, as a crash report is.
  const changed = await ServerModel.findOneAndUpdate(
    {
      _id: server._id,
      containerId: item.containerId,
      status: { $in: ["stopped", "error"] },
      nodeReports: { $ne: item.id },
      $or: [{ crash: null }, { "crash.halted": { $ne: true } }, { "crash.lastAt": { $lt: at } }],
    },
    {
      $set: { status: "stopped", containerStatus: "exited" },
      $push: { nodeReports: { $each: [item.id], $slice: -REPORTS_KEPT_PER_SERVER } },
    },
  );
  if (!changed) return;

  void sendServerEventToDiscordModule(
    server._id.toString(),
    "SERVER_STOPPED",
    server.name,
    "Server was stopped from inside the server while the panel could not reach its node; the node kept it stopped.",
  );
  const owner = await ownerOf(server.projectKey);
  if (owner) {
    await logAction(server.projectKey, "SERVER_STOPPED_BY_NODE", owner, {
      serverId: server._id.toString(),
      serverName: server.name,
      nodeName,
    });
  }
}

async function bootStarted(
  nodeId: string,
  nodeName: string,
  item: Extract<AloneItem, { type: "boot-started" }>,
): Promise<void> {
  const server = await serverOf(nodeId, item);
  if (!server) return;
  const owner = await ownerOf(server.projectKey);
  if (owner) {
    await logAction(server.projectKey, "SERVER_STARTED_BY_NODE", owner, {
      serverId: server._id.toString(),
      serverName: server.name,
      nodeName,
    });
  }
}

/**
 * Takes what a node reports it did alone. Returns the ids it took: all of
 * them, also those about a server the panel does not have (any more) on that
 * node, which are let go; but for a server kept stopped while a start or stop
 * of it runs, which the runner sends again. Only servers of that node are touched. First every
 * server of the node is compared, so a crash report is applied to what the
 * node has now; after a boot (one per session of the runner) the servers
 * that start with the host and are still stopped are started. A report
 * without items does nothing.
 */
export async function takeReport(
  nodeId: string,
  items: AloneItem[],
  after: { compare(nodeId: string): Promise<void>; bootStart(nodeId: string): Promise<void> },
  sessionId: string,
): Promise<string[]> {
  if (items.length === 0) return [];
  const s = state();
  // Sent again because the runner did not hear that it was taken: nothing new,
  // so no compare either.
  if (items.every((item) => s.taken.has(item.id))) return items.map((item) => item.id);
  await connectDB();
  const node = await NodeModel.findById(nodeId).select("name").lean();
  const nodeName = node?.name ?? nodeId;
  let booted = false;
  // Not taken now: answered as not taken, so the runner sends them again.
  const later = new Set<string>();

  await after.compare(nodeId);

  for (const item of items) {
    if (s.taken.has(item.id)) continue;
    s.taken.add(item.id);
    if (s.taken.size > TAKEN_KEPT) s.taken.delete(s.taken.values().next().value!);
    try {
      if (item.type === "booted") booted = true;
      else if (item.type === "crash-stopped") await crashStopped(nodeId, nodeName, item);
      else if (item.type === "clean-stopped") {
        if ((await cleanStopped(nodeId, nodeName, item)) === "later") {
          s.taken.delete(item.id);
          later.add(item.id);
        }
      } else if (item.type === "boot-started") await bootStarted(nodeId, nodeName, item);
      // boot-missing and boot-failed: the boot start below takes those servers.
    } catch (err) {
      console.warn(`[nodes] Taking what node ${nodeName} did alone failed:`, err);
    }
  }

  // A runner boots once per session: more "booted" items start nothing more.
  if (booted && s.bootedIn.get(nodeId) !== sessionId) {
    s.bootedIn.set(nodeId, sessionId);
    await after.bootStart(nodeId);
  }
  return items.filter((item) => !later.has(item.id)).map((item) => item.id);
}

export function forgetTaken(): void {
  state().taken.clear();
  state().bootedIn.clear();
}
