import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer, type IServerCrash } from "@/lib/db/models/server";
import { nextCrash } from "@/host/rules/crash";
import { getLocalHost, hostFor, isLocalHost, LOCAL_HOST_ID, localHostOff, onHost } from "@/lib/hosts";
import type { HostContainerEvent } from "@/host/types";
import { RecentSignals } from "@/lib/docker/recent-signals";
import {
  sendServerEventToDiscordModule,
  type DiscordServerEventType,
} from "@/lib/services/discord-module.service";
import {
  holdLifecycleOp,
  isLifecycleOpActive,
  STOP_TIMEOUT_SECONDS,
} from "@/lib/docker/lifecycle-ops";
import {
  isContainerNotFound,
  syncAllServerStatuses,
  syncHostServerStatuses,
  syncServerStatus,
  syncServerStatusChanged,
} from "@/lib/docker/status-sync";
import {
  CRASH_LOOP_LIMIT,
  CRASH_STREAK_GAP_MS,
  describeExit,
} from "@/lib/docker/server-state";
import { keepIfCurrent, removeOutdatedKeptContainers } from "@/lib/docker/kept-container";
import { leaveNodeListSoon } from "@/lib/nodes/leave-list";

/**
 * What the panel does with Docker's container events.
 *
 * Starts and stops the panel performs itself are not handled here: the
 * operation that asked for them stores the outcome (see lifecycle-ops). This
 * listener covers what happens to a server without the panel asking:
 *
 *   - it crashes                → recorded; Docker restarts it; after
 *                                 CRASH_LOOP_LIMIT crashes in a row the panel
 *                                 stops it and reports the error
 *   - it is stopped from inside
 *     ("/stop" in the game)     → the panel stops the container, so Docker
 *                                 does not start it again; status "stopped"
 *   - it is stopped or started
 *     from outside the panel    → status follows
 *   - its container is removed  → status follows
 *
 * Server containers run with a restart policy, so Docker brings a server back
 * up whenever its process exits on its own. A single exit is therefore not a
 * state the panel shows: the server is running again a moment later.
 *
 * The events of a node come from its runner (POST /api/runner/events), with
 * the same rules; an event is only ever about a server of the host it came
 * from, so a node cannot touch the servers of another host.
 */

export { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS };

const RETRY_DELAY_MS = 5_000;
const SYNC_INTERVAL_MS = 60_000;

/** How long a stop request or an out-of-memory kill is remembered for the exit that follows it. */
const SIGNAL_MEMORY_MS = 2 * 60_000;
/** At most this many containers' signals are remembered per host. */
const SIGNALS_PER_HOST = 1_000;
/** Events remembered per host for the replay check. */
const DEDUPE_LIMIT = 2_000;

/** The parts of a Docker event this listener reads. */
export interface ContainerEvent {
  action: string;
  actor: { id: string; attributes: Record<string, string> };
  timestamp: Date;
  raw?: unknown;
}

interface ListenerState {
  started: boolean;
  /**
   * Events already handled, per host. The stream replays the last second
   * when it reconnects. One set per host: a node's events never push the
   * local host's (or another node's) out.
   */
  seen: Map<string, Set<string>>;
  /** host and container → when someone asked Docker to stop or kill it */
  signalled: RecentSignals;
  /** host and container → when the kernel killed it for exceeding its memory limit */
  outOfMemory: RecentSignals;
  /** container id → tail of that container's event queue */
  queues: Map<string, Promise<void>>;
}

// On globalThis so a dev-server module reload does not subscribe a second time.
const state = globalThis as typeof globalThis & {
  __aetheraEventListenerV2?: ListenerState;
};
const listener: ListenerState = (state.__aetheraEventListenerV2 ??= {
  started: false,
  seen: new Map<string, Set<string>>(),
  signalled: new RecentSignals({ ttlMs: SIGNAL_MEMORY_MS, perHost: SIGNALS_PER_HOST }),
  outOfMemory: new RecentSignals({ ttlMs: SIGNAL_MEMORY_MS, perHost: SIGNALS_PER_HOST }),
  queues: new Map<string, Promise<void>>(),
});

/** For tests: how much the listener remembers. */
export function listenerSizes(): { seen: Record<string, number>; signalled: number; outOfMemory: number } {
  return {
    seen: Object.fromEntries([...listener.seen].map(([host, set]) => [host, set.size])),
    signalled: listener.signalled.size(),
    outOfMemory: listener.outOfMemory.size(),
  };
}

function isAetheraContainer(attributes: Record<string, string>): boolean {
  return attributes["aethera.type"] !== undefined;
}

function isDuplicate(event: ContainerEvent, hostId: string): boolean {
  const timeNano = (event.raw as { timeNano?: number } | undefined)?.timeNano;
  const key = `${event.actor.id}:${event.action}:${timeNano ?? event.timestamp.getTime()}`;
  let seen = listener.seen.get(hostId);
  if (!seen) listener.seen.set(hostId, (seen = new Set()));
  if (seen.has(key)) return true;

  seen.add(key);
  if (seen.size > DEDUPE_LIMIT) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  return false;
}

function notify(
  server: Pick<IServer, "_id" | "name">,
  type: DiscordServerEventType,
  details: string,
): void {
  // Never rejects: the Discord module being away must not affect event handling.
  void sendServerEventToDiscordModule(server._id.toString(), type, server.name, details);
}

/**
 * The server an event is about, or null if it is not about a server's
 * current container.
 */
async function findServer(event: ContainerEvent, hostId: string): Promise<IServer | null> {
  const byContainer = await ServerModel.findOne({
    containerId: event.actor.id,
    ...onHost(hostId),
  }).lean<IServer>();
  if (byContainer) return byContainer;

  // A container's id is stored only once its deploy has returned. Until then
  // the labels it was deployed with say whose it is.
  const projectKey = event.actor.attributes["aethera.project"];
  const identifier = event.actor.attributes["aethera.identifier"];
  if (!projectKey || !identifier) return null;

  const byLabels = await ServerModel.findOne({ projectKey, identifier, ...onHost(hostId) }).lean<IServer>();
  // Pointing at another container: this event is about one that was replaced.
  return byLabels && !byLabels.containerId ? byLabels : null;
}

async function handleStart(event: ContainerEvent, hostId: string): Promise<void> {
  const server = await findServer(event, hostId);
  if (!server) return;

  const serverId = server._id.toString();
  if (isLifecycleOpActive(serverId)) return;

  const { changed } = await syncServerStatusChanged(serverId);

  // Started from outside the panel, said by the write that stored it running
  // (the pass over the kept containers may be the one, #121). A restart
  // after a crash does not get here as a change: the status stayed "running"
  // throughout.
  if (changed?.to === "running" && (changed.from === "stopped" || changed.from === "error")) {
    notify(server, "SERVER_STARTED", "Server is now online.");
  }
}

/** Docker reports "stop" only for a stop that was requested, never for a crash. */
async function handleStop(event: ContainerEvent, hostId: string): Promise<void> {
  const server = await findServer(event, hostId);
  if (!server || isLifecycleOpActive(server._id.toString())) return;

  const changed = await ServerModel.findOneAndUpdate(
    { _id: server._id, status: { $in: ["running", "starting"] } },
    { $set: { status: "stopped", containerStatus: "exited" } },
  );
  if (changed) notify(server, "SERVER_STOPPED", "Server has been stopped.");
}

async function handleDestroy(event: ContainerEvent, hostId: string): Promise<void> {
  const server = await ServerModel.findOne({ containerId: event.actor.id, ...onHost(hostId) }).lean<IServer>();
  if (!server) return;

  const serverId = server._id.toString();
  if (isLifecycleOpActive(serverId)) return;

  await syncServerStatus(serverId);
}

async function handleDie(event: ContainerEvent, hostId: string): Promise<void> {
  const containerId = event.actor.id;
  const now = Date.now();

  // Per host: a node's events never count for a container of another host.
  const wasAskedToStop = listener.signalled.take(hostId, containerId, now);
  const outOfMemory = listener.outOfMemory.take(hostId, containerId, now);
  const exitCode = Number.parseInt(event.actor.attributes["exitCode"] ?? "", 10);

  // Asked to stop (by the panel or from outside): not a crash.
  if (wasAskedToStop) return;
  if (!Number.isFinite(exitCode)) return;

  const server = await findServer(event, hostId);
  if (!server) return;
  if (server.status !== "running" && server.status !== "starting") return;

  if (exitCode === 0 && !outOfMemory) {
    await handleCleanExit(server, containerId);
    return;
  }

  const previous = server.crash;
  const at = event.timestamp;
  const { streak, halt } = nextCrash(
    previous
      ? {
          count: previous.count,
          firstAt: new Date(previous.firstAt).getTime(),
          lastAt: new Date(previous.lastAt).getTime(),
          lastExitCode: previous.lastExitCode,
          halted: previous.halted,
        }
      : null,
    { exitCode, at: at.getTime() },
  );

  const crash: IServerCrash = {
    count: streak.count,
    firstAt: new Date(streak.firstAt),
    lastAt: at,
    lastExitCode: exitCode,
  };
  const what = outOfMemory ? "ran out of memory" : "crashed";

  if (halt) {
    await haltCrashLoop(server, containerId, crash, describeExit(exitCode, outOfMemory), what);
    return;
  }

  const recorded = await ServerModel.findOneAndUpdate(
    { _id: server._id, status: { $in: ["running", "starting"] } },
    { $set: { crash } },
  );
  if (recorded) {
    notify(
      server,
      "SERVER_ERROR",
      `Server ${what} (exit code: ${exitCode}). Restarting automatically.`,
    );
  }
}

/**
 * Stops a server's container through Docker, which is the only way to make
 * the restart policy leave it down, then lets `settle` store the outcome.
 * The status is claimed for the duration, like for any other stop.
 *
 * Does nothing when a stop is already under way. If Docker cannot stop the
 * container, the server gets its "running" status back: Docker keeps
 * restarting it, and the next exit tries again.
 */
async function stopForGood(
  server: IServer,
  containerId: string,
  claim: Record<string, unknown>,
  settle: () => Promise<void>,
): Promise<void> {
  const serverId = server._id.toString();
  const release = holdLifecycleOp(serverId);

  try {
    const claimed = await ServerModel.findOneAndUpdate(
      { _id: server._id, status: { $in: ["running", "starting"] } },
      { $set: { status: "stopping", ...claim } },
    );
    if (!claimed) return;

    try {
      await hostFor(server).containers.stop(containerId, STOP_TIMEOUT_SECONDS);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (!isContainerNotFound(err) && code !== "CONTAINER_ALREADY_STOPPED") {
        console.warn(`[event-listener] Could not stop the container of server ${serverId}:`, err);
        await ServerModel.updateOne(
          { _id: server._id, status: "stopping" },
          { $set: { status: "running" } },
        );
        return;
      }
    }

    await settle();
  } finally {
    release();
  }
}

/**
 * Stops a server that keeps crashing, so Docker does not restart it forever.
 * The container is kept: its log is the only record of what went wrong.
 */
async function haltCrashLoop(
  server: IServer,
  containerId: string,
  crash: IServerCrash,
  reason: string,
  what: string,
): Promise<void> {
  await stopForGood(server, containerId, { crash }, async () => {
    await ServerModel.updateOne(
      { _id: server._id, status: "stopping" },
      {
        $set: {
          status: "error",
          containerStatus: `${reason}, ${crash.count} times in a row — stopped`,
          "crash.halted": true,
        },
      },
    );
    // Off its node's start list, without holding the server or its events.
    leaveNodeListSoon(server);
    notify(
      server,
      "SERVER_ERROR",
      `Server ${what} ${crash.count} times in a row (exit code: ${crash.lastExitCode}) and has been stopped. ` +
        "Check the console log, then start it again.",
    );
  });
}

/**
 * Whether a call to the server's node failed because the node could not be
 * asked: what it did is not known (as server.service's nodeWentAway).
 */
function nodeWentAway(server: IServer, err: unknown): boolean {
  return !isLocalHost(server) && (err as { code?: string } | null)?.code === "HOST_UNREACHABLE";
}

/**
 * The server process ended on its own with exit code 0: someone typed "/stop"
 * in the game or the console. They want the server off, but Docker's restart
 * policy starts the container again on any exit, so the panel stops it.
 * The container is kept, as after a soft stop from the panel: only if it is
 * the one the panel would make now (kept-container).
 */
async function handleCleanExit(server: IServer, containerId: string): Promise<void> {
  // A start or stop by the panel is in progress: the outcome is its to store.
  if (isLifecycleOpActive(server._id.toString())) return;

  await stopForGood(server, containerId, {}, async () => {
    // The record as a start reads it, so the stamp is the one a start compares.
    const now = await ServerModel.findById(server._id);
    let kept = true;
    try {
      if (now) kept = await keepIfCurrent(now, containerId);
    } catch (err) {
      console.warn(`[event-listener] Could not check the kept container of server ${server._id}:`, err);
      // As after a soft stop whose check failed: the container stays as it
      // is, maybe outdated, so the server is in error, which keeps it off its
      // node's list of servers to start at a boot. A node that went away
      // meanwhile leaves it stopping: the compare when the node is back
      // settles it, and the pass over the kept containers then checks it.
      if (nodeWentAway(server, err)) return;
      const failed = await ServerModel.findOneAndUpdate(
        { _id: server._id, status: "stopping" },
        { $set: { status: "error", containerStatus: err instanceof Error && err.message ? err.message : "stop failed" } },
      );
      if (failed) {
        notify(
          server,
          "SERVER_ERROR",
          "Server was stopped from inside the server, but its container could not be checked. Start it again from the panel.",
        );
        leaveNodeListSoon(server);
      }
      return;
    }
    const stopped = await ServerModel.findOneAndUpdate(
      { _id: server._id, status: "stopping" },
      kept
        ? { $set: { status: "stopped", containerStatus: "exited" } }
        : { $set: { status: "stopped" }, $unset: { containerId: 1, containerStatus: 1 } },
    );
    if (stopped) notify(server, "SERVER_STOPPED", "Server was stopped from inside the server.");
  });
}

/**
 * A stop request or an out-of-memory kill, kept for the exit that follows.
 * A node's is kept only for a container of one of its servers: what it
 * reports of anything else is no business of the panel's.
 */
async function rememberSignal(event: ContainerEvent, hostId: string): Promise<void> {
  if (hostId !== LOCAL_HOST_ID) {
    await connectDB();
    if (!(await findServer(event, hostId))) return;
  }
  const memory = event.action === "kill" ? listener.signalled : listener.outOfMemory;
  memory.note(hostId, event.actor.id, Date.now());
}

/**
 * Handles one Docker container event of a host (the local one unless said
 * otherwise). Exported for tests.
 */
export async function handleContainerEvent(event: ContainerEvent, hostId: string = LOCAL_HOST_ID): Promise<void> {
  if (!isAetheraContainer(event.actor.attributes)) return;
  if (isDuplicate(event, hostId)) return;

  switch (event.action) {
    case "kill":
    case "oom":
      await rememberSignal(event, hostId);
      return;
    case "die":
    case "start":
    case "stop":
    case "destroy":
      break;
    default:
      return;
  }

  await connectDB();

  if (event.action === "die") await handleDie(event, hostId);
  else if (event.action === "start") await handleStart(event, hostId);
  else if (event.action === "stop") await handleStop(event, hostId);
  else await handleDestroy(event, hostId);
}

function fromHost(event: HostContainerEvent): ContainerEvent {
  return {
    action: event.action,
    actor: { id: event.containerId, attributes: event.attributes },
    timestamp: new Date(event.time),
    ...(event.timeNano !== undefined ? { raw: { timeNano: event.timeNano } } : {}),
  };
}

/** Events of one container are handled in the order Docker sent them. */
function enqueue(event: ContainerEvent, hostId: string = LOCAL_HOST_ID): void {
  const id = `${hostId}:${event.actor.id}`;
  const tail = (listener.queues.get(id) ?? Promise.resolve())
    .then(() => handleContainerEvent(event, hostId))
    .catch((err) =>
      console.warn(`[event-listener] Handling "${event.action}" for ${id} failed:`, err),
    );

  listener.queues.set(id, tail);
  void tail.then(() => {
    if (listener.queues.get(id) === tail) listener.queues.delete(id);
  });
}

let syncRunning = false;

async function syncAll(): Promise<void> {
  if (syncRunning) return;
  syncRunning = true;
  try {
    await syncAllServerStatuses();
  } catch (err) {
    console.warn("[event-listener] Status sync failed:", err);
  } finally {
    syncRunning = false;
  }
  // Each node that is there gets its list of what to do alone, if it changed.
  try {
    const { listNodeIdsOnline } = await import("@/lib/nodes/node.service");
    const { syncAutonomy } = await import("@/lib/nodes/alone");
    for (const nodeId of await listNodeIdsOnline()) {
      await syncAutonomy(nodeId).catch((err) => console.warn(`[event-listener] Sending node ${nodeId} its list failed:`, err));
    }
  } catch (err) {
    console.warn("[event-listener] Sending nodes their lists failed:", err);
  }
  await syncAllRoutes();
}

/**
 * Each host's routes, every minute: sent when they changed; otherwise its
 * router's state is asked (so a crash shows), and a router that does not run
 * (it crashed, or the host lost its file) is sent the whole wish again. A host
 * without a domain is neither sent nor asked anything.
 */
export async function syncAllRoutes(): Promise<void> {
  try {
    const { listNodeIdsOnline } = await import("@/lib/nodes/node.service");
    const { syncRoutes } = await import("@/lib/routing/routes-sync");
    const hostIds = [...(localHostOff() ? [] : [LOCAL_HOST_ID]), ...(await listNodeIdsOnline())];
    for (const hostId of hostIds) {
      try {
        await syncRoutes(hostId, { check: true });
      } catch (err) {
        console.warn(`[event-listener] Sending host ${hostId} its routes failed:`, err);
      }
    }
  } catch (err) {
    console.warn("[event-listener] Sending the hosts their routes failed:", err);
  }
}

/**
 * Takes the nodes' events, by the same rules, each for the servers of its
 * node, and compares a node whose runner connected anew. Safe to call more
 * than once.
 */
export async function listenToNodes(): Promise<void> {
  const flag = globalThis as typeof globalThis & { __aetheraNodeListening?: boolean };
  if (flag.__aetheraNodeListening) return;
  flag.__aetheraNodeListening = true;
  const { onNodeEvent, onNodeNeedsCompare } = await import("@/lib/nodes/node-events");
  onNodeEvent((nodeId, event) => enqueue(fromHost(event), nodeId));
  // Events dropped past a node's budget: what they would have changed is
  // settled by comparing the node.
  onNodeNeedsCompare((nodeId) =>
    void compareNode(nodeId).catch((err) => console.warn(`[event-listener] Comparing node ${nodeId} failed:`, err)),
  );
  const { onNodeConnected } = await import("@/lib/nodes/presence");
  // Servers nodes only: a CloudNet node has no containers to compare.
  onNodeConnected((nodeId) => compareNode(nodeId), { roles: ["servers"] });
  // What a node's backup jobs left open while it was away (backup-settle).
  const { watchNodeBackups } = await import("@/lib/services/backup-settle");
  watchNodeBackups();
}

/** For tests: lets every queued event be handled. */
export async function eventsHandled(): Promise<void> {
  while (listener.queues.size) await Promise.all([...listener.queues.values()]);
}

/** A node's compare that runs, and the one that waits for it (none yet: null). */
interface NodeCompares {
  tail: Promise<void>;
  waiting: Promise<void> | null;
}

// On globalThis, as the listener: a dev-server module reload keeps the turns.
const comparing = globalThis as typeof globalThis & { __aetheraNodeCompares?: Map<string, NodeCompares> };
const nodeCompares = (comparing.__aetheraNodeCompares ??= new Map<string, NodeCompares>());

/**
 * A node whose runner connected anew: every server of it compared with what
 * the node has (whatever happened while it was away), and its list sent.
 *
 * One compare of a node at a time (#121): the runner's connect and its
 * report both ask for one, and the report's boot start must come after the
 * pass over the kept containers, not meet a container it is removing. Calls
 * while one runs are one compare after it: it starts after each of them was
 * made, so it sees what each would have seen.
 *
 * The turns, like the lifecycle ops the pass holds (kept-container), are of
 * this process: a second panel process on the same database would not see
 * them, and its sync could store `stopped` with a container the first one is
 * removing (#121, 7). That is why the panel runs as one process per database,
 * enforced when it starts (panel-lease.ts); nothing here is shared.
 */
export function compareNode(nodeId: string): Promise<void> {
  const turn = nodeCompares.get(nodeId) ?? { tail: Promise.resolve(), waiting: null };
  if (turn.waiting) return turn.waiting;
  const run = turn.tail.then(() => {
    turn.waiting = null;
    return compareNodeNow(nodeId);
  });
  turn.waiting = run;
  const tail = run.catch(() => {});
  turn.tail = tail;
  nodeCompares.set(nodeId, turn);
  void tail.then(() => {
    if (turn.tail === tail && nodeCompares.get(nodeId) === turn) nodeCompares.delete(nodeId);
  });
  return run;
}

async function compareNodeNow(nodeId: string): Promise<void> {
  const { syncAutonomy } = await import("@/lib/nodes/alone");
  await syncHostServerStatuses(nodeId);
  // Whether it hardens now (its runner may have been changed while away):
  // a kept container made without hardening is not current on a node that does.
  const { askHardening } = await import("@/lib/nodes/presence");
  await askHardening(nodeId).catch((err) =>
    console.warn(`[event-listener] Asking node ${nodeId} whether it hardens failed:`, err),
  );
  // What its stopped servers kept that its next boot must not start as it is.
  await removeOutdatedKeptContainers(nodeId).catch((err) =>
    console.warn(`[event-listener] Checking the kept containers of node ${nodeId} failed:`, err),
  );
  // Sent whatever it was sent before: its runner is a new one.
  await syncAutonomy(nodeId, true);
  // Its router may have been away, or lost its file: the whole wish again.
  try {
    const { forgetRoutes, syncRoutes } = await import("@/lib/routing/routes-sync");
    forgetRoutes(nodeId);
    await syncRoutes(nodeId, { force: true });
  } catch (err) {
    console.warn(`[event-listener] Sending node ${nodeId} its routes failed:`, err);
  }
}

/**
 * Starts following Docker's container events, and keeps server statuses in
 * line with Docker: once now (whatever happened while the panel was down was
 * not seen) and then every minute as a safety net for missed events.
 *
 * Safe to call more than once.
 */
export async function startEventListener(): Promise<void> {
  if (listener.started) return;
  listener.started = true;

  const timer = setInterval(() => void syncAll(), SYNC_INTERVAL_MS);
  timer.unref?.();

  await listenToNodes();

  // The panel's own router: started, and told its routes.
  void (async () => {
    try {
      const { startLocalRouting } = await import("@/lib/hosts");
      await startLocalRouting();
      const { syncRoutes } = await import("@/lib/routing/routes-sync");
      await syncRoutes(LOCAL_HOST_ID, { force: true });
    } catch (err) {
      console.warn("[event-listener] Starting the routing of this machine failed:", err);
    }
  })();

  // Said once, not on every retry: a Docker daemon that is down for an hour
  // would otherwise fill the log with the same stack trace every few seconds.
  let reportedDown = false;

  async function connect(): Promise<void> {
    try {
      // One subscription for the lifetime of the process: it reconnects by
      // itself when the stream drops. Subscribing again on an error would add
      // a second stream, and every event would be handled twice.
      await getLocalHost().containers.watchEvents({
        onEvent: (event) => enqueue(fromHost(event)),
        onError: (err) => {
          console.warn("[event-listener] Docker event stream error (reconnecting):", err);
        },
      });

      if (reportedDown) console.info("[event-listener] Docker is reachable again");
      reportedDown = false;

      void syncAll();
    } catch (err) {
      if (!reportedDown) {
        console.warn(
          `[event-listener] Docker is not reachable — retrying every ${RETRY_DELAY_MS} ms`,
          err,
        );
        reportedDown = true;
      }
      setTimeout(() => void connect(), RETRY_DELAY_MS).unref?.();
    }
  }

  await connect();
}
