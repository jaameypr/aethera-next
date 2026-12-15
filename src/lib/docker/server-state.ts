/**
 * The one place that decides what a server's stored status should be, given
 * what Docker reports about its container. Pure: no database, no Docker.
 *
 * Everything that compares the two (the status endpoint, the sync at boot,
 * the periodic sync) goes through reconcileStatus, so they cannot disagree.
 */

export type ServerStatus = "stopped" | "starting" | "running" | "stopping" | "error";

import { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS } from "@/host/rules/crash";

// The crash rule itself is host code: a host acting on its own applies it too.
export { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS };

/** What Docker says about a server's container. */
export type ContainerObservation =
  /** Docker could not be asked. Says nothing about the container. */
  | { kind: "unavailable" }
  /** There is no such container (never created, or removed). */
  | { kind: "missing" }
  | {
      kind: "present";
      running: boolean;
      exitCode: number;
      oomKilled: boolean;
      /** Docker's own state word: running, exited, restarting, … */
      state: string;
      startedAt?: string;
      /** The labels it was created with: whether it was made hardened, read from the same look. */
      labels: Record<string, string>;
    };

export interface StatusPatch {
  status?: ServerStatus;
  /** null clears the stored text */
  containerStatus?: string | null;
  /** The stored container id points at nothing and must be dropped */
  clearContainer?: boolean;
}

/** Human-readable reason for a container that is no longer running. */
export function describeExit(exitCode: number, oomKilled = false): string {
  if (oomKilled) return `out of memory (exit ${exitCode})`;
  if (exitCode === 0) return "exited";
  return `crashed (exit ${exitCode})`;
}

/**
 * Returns the change to store, or null when stored state already matches.
 *
 * @param current.operationActive a start/stop for this server is running in
 *   this process right now. It owns the status until it finishes. A
 *   transitional status without one was left behind by a process that is
 *   gone, and is resolved from what Docker shows.
 */
export function reconcileStatus(
  current: { status: ServerStatus; hasContainerId: boolean; operationActive: boolean },
  observed: ContainerObservation,
): StatusPatch | null {
  // No answer from Docker is not evidence that the server stopped.
  if (observed.kind === "unavailable") return null;

  if (current.operationActive) return null;

  const { status, hasContainerId } = current;

  if (observed.kind === "missing") {
    const clearContainer = hasContainerId ? { clearContainer: true } : {};
    switch (status) {
      case "running":
      case "stopping":
        return { status: "stopped", containerStatus: null, ...clearContainer };
      case "starting":
        return {
          status: "error",
          containerStatus: "start was interrupted",
          ...clearContainer,
        };
      case "stopped":
        return hasContainerId ? { containerStatus: null, clearContainer: true } : null;
      case "error":
        // Keep the reason the server failed for; only drop the dead id.
        return hasContainerId ? { clearContainer: true } : null;
    }
  }

  if (observed.running) {
    if (status === "running") return null;
    return { status: "running", containerStatus: observed.state };
  }

  switch (status) {
    case "running":
    case "starting":
      return observed.exitCode === 0 && !observed.oomKilled
        ? { status: "stopped", containerStatus: "exited" }
        : {
            status: "error",
            containerStatus: describeExit(observed.exitCode, observed.oomKilled),
          };
    case "stopping":
      return { status: "stopped", containerStatus: "exited" };
    case "stopped":
    case "error":
      // An error stays an error until the server is started again: a crashed
      // server must not quietly turn into a stopped one.
      return null;
  }
}
