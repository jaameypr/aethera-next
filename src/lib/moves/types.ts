/**
 * What the pages are told about moves and "empty this host" runs (no
 * server-only imports: client components use these types).
 */

export type MoveStateView =
  | "moving"
  | "failed"
  | "moved"
  | "reverting"
  | "reverted"
  | "confirming"
  | "confirmed";

/** Where a move is, for the progress line on the server page. */
export type MoveStepView =
  | "marked"
  | "stopping"
  | "listing"
  | "copying"
  | "verifying"
  | "backups"
  | "switching"
  | "switched"
  | "placed"
  | "starting"
  | "settingAside"
  | "done"
  | "revertStopping"
  | "revertSwitching"
  | "revertRestoring"
  | "revertSettingAside"
  | "revertStarting"
  | "returning";

export interface MoveHostView {
  /** "local" or a node's id. */
  id: string;
  /** The node's name; null for the panel's own machine. */
  name: string | null;
  online: boolean;
}

/** The latest move of a server, as GET /api/servers/<id>/move gives it (null: none worth showing). */
export interface MoveView {
  id: string;
  state: MoveStateView;
  step: MoveStepView;
  from: MoveHostView;
  to: MoveHostView;
  wasRunning: boolean;
  /** The game port picked for the target, when it is not the server's own; absent otherwise. */
  port?: number;
  startedAt: string;
  finishedAt: string | null;
  /** Why it failed (in English, as the host or the panel said it). */
  error: string | null;
  /** The last log lines of a start that failed on the target. */
  logLines: string[];
  /**
   * The copy left behind, waiting for a confirmation: after a move on the
   * source, after "back to the state before the move" on the target.
   */
  left: { host: MoveHostView; bytes: number | null; backups: number } | null;
  /**
   * Cleanups that wait for a host to be reachable, by kind (MoveCleanup in
   * db/models/server-move): "restartOnSource" and "setAside" are the
   * source's, the others ("discardStaging", "withdrawPlaced", "removeCopies",
   * "removeTargetContainer") the target's.
   */
  pending: string[];
  /** The user may confirm (delete the copy left behind) now. */
  canConfirm: boolean;
  /** The user may go back to the state before the move now. */
  canRevert: boolean;
  /** Part of an "empty this host" run. */
  runId: string | null;
}

/** POST /api/servers/<id>/move */
export interface MoveRequest {
  /** "local" or a node's id. */
  to: string;
  /** Seconds of chat warning before the stop; 0 or absent: none. At most 300. */
  warnSeconds?: number;
  /** Another game port on the target, when the server's own is taken there. */
  port?: number;
}

/** POST /api/servers/<id>/move/revert */
export interface RevertRequest {
  /** The user read that everything since the move is lost. */
  understood: true;
}

export type EmptyRunStateView =
  | "running"
  | "stopping"
  | "stopped"
  | "done"
  | "interrupted"
  | "confirming"
  | "confirmed";

export type EmptyItemStateView = "waiting" | "moving" | "moved" | "failed" | "skipped";

export interface EmptyRunItemView {
  kind: "server" | "backup";
  id: string;
  name: string;
  projectKey: string | null;
  state: EmptyItemStateView;
  /** Why it was skipped or failed (English). */
  reason: string | null;
}

/** The latest run of "empty this host" for a host, as GET /api/nodes/<id>/empty gives it (null: none). */
export interface EmptyRunView {
  id: string;
  state: EmptyRunStateView;
  from: MoveHostView;
  to: MoveHostView;
  items: EmptyRunItemView[];
  startedAt: string;
  finishedAt: string | null;
  /** What the run moved waits for the one confirmation. */
  canConfirm: boolean;
  /** The run can be stopped (it ends after the server it moves now). */
  canStop: boolean;
}

/** POST /api/nodes/<id>/empty */
export interface EmptyRequest {
  /** "local" or a node's id: where everything goes. */
  to: string;
}
