import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer, type IServerCrash } from "@/lib/db/models/server";
import { nextCrash } from "@/host/rules/crash";
import { getLocalHost, hostFor } from "@/lib/hosts";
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
  syncServerStatus,
} from "@/lib/docker/status-sync";
import {
  CRASH_LOOP_LIMIT,
  CRASH_STREAK_GAP_MS,
  describeExit,
} from "@/lib/docker/server-state";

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
 */

export { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS };

const RETRY_DELAY_MS = 5_000;
const SYNC_INTERVAL_MS = 60_000;

/** How long a stop request or an out-of-memory kill is remembered for the exit that follows it. */
const SIGNAL_MEMORY_MS = 2 * 60_000;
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
  /** Events already handled. The stream replays the last second when it reconnects. */
  seen: Set<string>;
  /** container id → when someone asked Docker to stop or kill it */
  signalled: Map<string, number>;
  /** container id → when the kernel killed it for exceeding its memory limit */
  outOfMemory: Map<string, number>;
  /** container id → tail of that container's event queue */
  queues: Map<string, Promise<void>>;
}

// On globalThis so a dev-server module reload does not subscribe a second time.
const state = globalThis as typeof globalThis & {
  __aetheraEventListener?: ListenerState;
};
const listener: ListenerState = (state.__aetheraEventListener ??= {
  started: false,
  seen: new Set<string>(),
  signalled: new Map<string, number>(),
  outOfMemory: new Map<string, number>(),
  queues: new Map<string, Promise<void>>(),
});

function isAetheraContainer(attributes: Record<string, string>): boolean {
  return attributes["aethera.type"] !== undefined;
}

function isDuplicate(event: ContainerEvent): boolean {
  const timeNano = (event.raw as { timeNano?: number } | undefined)?.timeNano;
  const key = `${event.actor.id}:${event.action}:${timeNano ?? event.timestamp.getTime()}`;
  if (listener.seen.has(key)) return true;

  listener.seen.add(key);
  if (listener.seen.size > DEDUPE_LIMIT) {
    const oldest = listener.seen.values().next().value;
    if (oldest !== undefined) listener.seen.delete(oldest);
  }
  return false;
}

/** Reads and clears a remembered moment; true if it was recent. */
function takeRecent(map: Map<string, number>, containerId: string, now: number): boolean {
  const at = map.get(containerId);
  map.delete(containerId);
  return at !== undefined && now - at <= SIGNAL_MEMORY_MS;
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
async function findServer(event: ContainerEvent): Promise<IServer | null> {
  const byContainer = await ServerModel.findOne({
    containerId: event.actor.id,
  }).lean<IServer>();
  if (byContainer) return byContainer;

  // A container's id is stored only once its deploy has returned. Until then
  // the labels it was deployed with say whose it is.
  const projectKey = event.actor.attributes["aethera.project"];
  const identifier = event.actor.attributes["aethera.identifier"];
  if (!projectKey || !identifier) return null;

  const byLabels = await ServerModel.findOne({ projectKey, identifier }).lean<IServer>();
  // Pointing at another container: this event is about one that was replaced.
  return byLabels && !byLabels.containerId ? byLabels : null;
}

async function handleStart(event: ContainerEvent): Promise<void> {
  const server = await findServer(event);
  if (!server) return;

  const serverId = server._id.toString();
  if (isLifecycleOpActive(serverId)) return;

  await syncServerStatus(serverId);

  // Started from outside the panel. A restart after a crash does not get
  // here as a change: the status stayed "running" throughout.
  if (server.status === "stopped" || server.status === "error") {
    const now = await ServerModel.findById(serverId).select("status").lean();
    if (now?.status === "running") notify(server, "SERVER_STARTED", "Server is now online.");
  }
}

/** Docker reports "stop" only for a stop that was requested, never for a crash. */
async function handleStop(event: ContainerEvent): Promise<void> {
  const server = await findServer(event);
  if (!server || isLifecycleOpActive(server._id.toString())) return;

  const changed = await ServerModel.findOneAndUpdate(
    { _id: server._id, status: { $in: ["running", "starting"] } },
    { $set: { status: "stopped", containerStatus: "exited" } },
  );
  if (changed) notify(server, "SERVER_STOPPED", "Server has been stopped.");
}

async function handleDestroy(event: ContainerEvent): Promise<void> {
  const server = await ServerModel.findOne({ containerId: event.actor.id }).lean<IServer>();
  if (!server) return;

  const serverId = server._id.toString();
  if (isLifecycleOpActive(serverId)) return;

  await syncServerStatus(serverId);
}

async function handleDie(event: ContainerEvent): Promise<void> {
  const containerId = event.actor.id;
  const now = Date.now();

  const wasAskedToStop = takeRecent(listener.signalled, containerId, now);
  const outOfMemory = takeRecent(listener.outOfMemory, containerId, now);
  const exitCode = Number.parseInt(event.actor.attributes["exitCode"] ?? "", 10);

  // Asked to stop (by the panel or from outside): not a crash.
  if (wasAskedToStop) return;
  if (!Number.isFinite(exitCode)) return;

  const server = await findServer(event);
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
    notify(
      server,
      "SERVER_ERROR",
      `Server ${what} ${crash.count} times in a row (exit code: ${crash.lastExitCode}) and has been stopped. ` +
        "Check the console log, then start it again.",
    );
  });
}

/**
 * The server process ended on its own with exit code 0: someone typed "/stop"
 * in the game or the console. They want the server off, but Docker's restart
 * policy starts the container again on any exit, so the panel stops it.
 * The container is kept, as after a stop from the panel.
 */
async function handleCleanExit(server: IServer, containerId: string): Promise<void> {
  // A start or stop by the panel is in progress: the outcome is its to store.
  if (isLifecycleOpActive(server._id.toString())) return;

  await stopForGood(server, containerId, {}, async () => {
    const stopped = await ServerModel.findOneAndUpdate(
      { _id: server._id, status: "stopping" },
      { $set: { status: "stopped", containerStatus: "exited" } },
    );
    if (stopped) notify(server, "SERVER_STOPPED", "Server was stopped from inside the server.");
  });
}

/** Handles one Docker container event. Exported for tests. */
export async function handleContainerEvent(event: ContainerEvent): Promise<void> {
  if (!isAetheraContainer(event.actor.attributes)) return;
  if (isDuplicate(event)) return;

  switch (event.action) {
    case "kill":
      listener.signalled.set(event.actor.id, Date.now());
      return;
    case "oom":
      listener.outOfMemory.set(event.actor.id, Date.now());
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

  if (event.action === "die") await handleDie(event);
  else if (event.action === "start") await handleStart(event);
  else if (event.action === "stop") await handleStop(event);
  else await handleDestroy(event);
}

/** Events of one container are handled in the order Docker sent them. */
function enqueue(event: ContainerEvent): void {
  const id = event.actor.id;
  const tail = (listener.queues.get(id) ?? Promise.resolve())
    .then(() => handleContainerEvent(event))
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

  // Said once, not on every retry: a Docker daemon that is down for an hour
  // would otherwise fill the log with the same stack trace every few seconds.
  let reportedDown = false;

  async function connect(): Promise<void> {
    try {
      // One subscription for the lifetime of the process: it reconnects by
      // itself when the stream drops. Subscribing again on an error would add
      // a second stream, and every event would be handled twice.
      await getLocalHost().containers.watchEvents({
        onEvent: (event) =>
          enqueue({
            action: event.action,
            actor: { id: event.containerId, attributes: event.attributes },
            timestamp: new Date(event.time),
            ...(event.timeNano !== undefined ? { raw: { timeNano: event.timeNano } } : {}),
          }),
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
