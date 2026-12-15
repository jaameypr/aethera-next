/**
 * Keeps a server's displayed status in step with the panel.
 *
 * Two things made the buttons look broken before:
 *
 *   - The status was only polled while it was "starting"/"stopping". Anything
 *     that happened at another time (a crash, a stop from another tab, a
 *     start that finished after a failed poll) showed up only after a reload.
 *
 *   - Pressing Stop showed "stopping" at once and polled at once. That poll
 *     raced the stop request itself: if it was answered first, it still said
 *     "running", the display snapped back to running and polling ended, so
 *     the server looked untouched and the button had to be pressed again.
 *
 * Here polling never stops, and an answer is only used if it was requested
 * after the last thing the user did. Framework-free so it can be tested.
 */

export type ServerStatus = "stopped" | "starting" | "running" | "stopping" | "error";

export interface StatusSnapshot {
  status: ServerStatus;
  /** False while the node the server is on cannot be reached: no action is offered. */
  hostReachable?: boolean;
  /** False: routed and running, but its host's router is not: players cannot reach it by name. */
  reachable?: false;
  /** Of a routed server: what its last start did with the players' addresses (see ConnectionSection). */
  routeProxy?: { proxy?: string; why?: string };
  /** Docker's state word, or the reason the server is in "error" */
  containerStatus?: string;
  /** Milliseconds the container has been up */
  uptime?: number;
  /** Present while crashes still matter (see getServerStatus). */
  crash?: {
    count: number;
    lastAt: string;
    lastExitCode: number;
    /** The panel stopped the server because it kept crashing */
    halted: boolean;
    /** Crashes in a row at which the server is stopped */
    limit: number;
  };
  /** Settings were changed since the server started; its next restart applies them. */
  restartPending?: boolean;
  /** Its container may still run with env keys the panel no longer allows; its next restart or start makes it anew. */
  envOutdated?: boolean;
  /** Its host hardens and its env turns the image's autopause on: it does not start until that key is removed. */
  autopauseRefused?: boolean;
  /** Ports of its own that another server of its host reserves: it does not start until one of the two has another one. */
  portsTaken?: number[];
  /** Its host hardens and its running container was made before: the panel's next start or restart makes it anew, hardened. */
  hardeningPending?: boolean;
  /** A restart that is planned for later. */
  scheduledRestart?: {
    /** ISO time of the restart */
    at: string;
    hard: boolean;
    announce: boolean;
    message?: string;
  };
}

export interface StatusPollerOptions {
  initial: StatusSnapshot;
  /** Resolves to null when the status could not be fetched. */
  fetchStatus: () => Promise<StatusSnapshot | null>;
  /** What to display now. */
  onChange: (snapshot: StatusSnapshot) => void;
  /**
   * The panel reports a new status that is not a step on the way (so not
   * "starting"/"stopping"): an operation finished, or something happened to
   * the server on its own.
   */
  onSettled?: (snapshot: StatusSnapshot, previous: ServerStatus) => void;
  /** Polling pauses while this returns false (page in a background tab). */
  isActive?: () => boolean;
  /** Interval while something is in progress. */
  fastMs?: number;
  /** Interval otherwise. */
  slowMs?: number;
}

export interface StatusPoller {
  start(): void;
  stop(): void;
  /** Fetches the status now (unless a request of the user is in flight). */
  poll(): Promise<void>;
  /**
   * The user asked for a start or stop. Shows the transitional status at once
   * and holds it until the request has been answered; call the returned
   * function with whether the panel accepted the request.
   */
  begin(transitional: "starting" | "stopping"): (accepted: boolean) => void;
}

function inProgress(status: ServerStatus): boolean {
  return status === "starting" || status === "stopping";
}

export function createStatusPoller(options: StatusPollerOptions): StatusPoller {
  const { fetchStatus, onChange, onSettled } = options;
  const isActive = options.isActive ?? (() => true);
  const fastMs = options.fastMs ?? 2_000;
  const slowMs = options.slowMs ?? 5_000;

  /** The last status the panel reported. */
  let confirmed = options.initial;
  /** What is displayed: `confirmed`, or the step the user just asked for. */
  let shown = options.initial;
  /** Requests of the user that have not been answered yet. */
  let pending = 0;
  /** Bumped by every user action; an answer from an earlier epoch is stale. */
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  function schedule() {
    if (!running) return;
    if (timer) clearTimeout(timer);
    const delay = pending > 0 || inProgress(shown.status) ? fastMs : slowMs;
    timer = setTimeout(async () => {
      timer = null;
      if (isActive()) await poll();
      schedule();
    }, delay);
  }

  async function poll(): Promise<void> {
    // Asked now, the panel may answer from before the request was handled.
    if (pending > 0) return;

    const askedIn = epoch;
    let snapshot: StatusSnapshot | null;
    try {
      snapshot = await fetchStatus();
    } catch {
      snapshot = null;
    }
    if (!snapshot || askedIn !== epoch || pending > 0) return;

    const previous = confirmed.status;
    confirmed = snapshot;
    shown = snapshot;
    onChange(snapshot);

    if (previous !== snapshot.status && !inProgress(snapshot.status)) {
      onSettled?.(snapshot, previous);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    poll,
    begin(transitional) {
      pending += 1;
      epoch += 1;
      shown = { ...shown, status: transitional };
      onChange(shown);
      schedule();

      let answered = false;
      return (accepted) => {
        if (answered) return;
        answered = true;
        pending -= 1;
        epoch += 1;

        if (!accepted) {
          // Nothing was started: back to what the panel last reported.
          shown = confirmed;
          onChange(shown);
        }
        void poll().then(schedule);
      };
    },
  };
}
