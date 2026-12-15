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
  /** Waits for its turn: at most two moves per node run at a time. */
  | "queued"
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
/** A cleanup an admin stopped waiting for, and what it left on its host. */
export interface MoveWaitGivenUpView {
  /** The cleanup (MoveCleanup): "discardStaging", "setAsideOnTarget", "removeCopies" or "setAside". */
  cleanup: string;
  host: MoveHostView;
  /** A folder it left there (in the host's folder of servers); null: none. */
  folder: string | null;
  /**
   * Backup archives it left there (as a backup's path names them); empty for
   * who may not see the server's backups, who sees `archiveCount` only.
   */
  archives: string[];
  archiveCount: number;
  at: string;
}

/** Backups made on the target while the server was there, after it went back (MoveView.targetBackups). */
export interface MoveTargetBackupsView {
  /** Empty for who may not see the server's backups: they see `count` only. */
  items: { id: string; name: string; size: number | null; createdAt: string }[];
  /** How many there are. */
  count: number;
  /** They are being moved back now. */
  moving: boolean;
  /** The user may move them back or keep them there now (both hosts reachable for moving back). */
  canMoveBack: boolean;
  canKeep: boolean;
  /** Those an earlier moving back could not move, and why (English); empty for who sees only `count`. One backup may be named twice. */
  failed: { id: string; name: string; error: string }[];
}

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
  /** Why it failed (in English, as the host or the panel said it): the detail behind `errorCode`. */
  error: string | null;
  /**
   * Why it failed, as a code the page translates: PANEL_RESTARTED, SERVER_GONE,
   * MOVE_UNCOPYABLE {count}, NOT_ENOUGH_DISK {gib}, MOVE_VERIFY_FAILED,
   * MOVE_FOREIGN_OWNER {count}, BACKUP_VERIFY_FAILED {name}, BACKUP_CHECKSUM_DIFFERS
   * {name} (the archive on the source is not the one its record's checksum names), BACKUP_RUNNING,
   * MOVE_START_FAILED, MOVE_NOT_READY, MOVE_MARK_LOST, MOVE_SWITCH_FAILED,
   * HOST_UNREACHABLE, TARGET_REVOKED, NOT_THE_MOVES_FOLDER, MOVE_MARK_MISSING
   * {host} (going back: the folder on that host lost the move's mark; see
   * canMarkAgain), MOVE_GIVEN_UP, REVERT_NOT_STARTED, MOVE_HOST_ERROR (a host's own words in `error`),
   * PORT_IN_USE (the server's port on the target was reserved by another server before the switch),
   * MOVE_FAILED (anything else, `error` says what).
   */
  errorCode: string | null;
  errorParams: Record<string, string | number> | null;
  /** After a failure: the server could not be started again on its source. */
  notRestarted: boolean;
  /** Why, where the page has words of its own: ROUTER_PORT (port 25565 is the source's router's now). */
  notRestartedCode: string | null;
  /** Going back puts it on the source by its name there: no port of its own is asked for it. */
  backByName: boolean;
  /** An admin gave it up: it ends as soon as the try that runs now has ended. */
  givingUp: boolean;
  /** Past the switch, the move waits for this host to be reachable again, and goes on then. */
  waitingFor: MoveHostView | null;
  /**
   * While its copy goes on (steps "copying" and "backups"): bytes of the
   * server's files and backup archives that passed so far, of all of them;
   * no total while the size of a backup it copies is not known yet.
   */
  copy: { bytes: number; total: number | null } | null;
  /** The last log lines of a start that failed on the target. */
  logLines: string[];
  /**
   * The copy left behind, waiting for a confirmation: after a move on the
   * source; after "back to the state before the move", or a failed move that
   * went back once its folder was in place on the target, on the target.
   */
  left: { host: MoveHostView; bytes: number | null; backups: number } | null;
  /**
   * Cleanups that wait for a host to be reachable, by kind (MoveCleanup in
   * db/models/server-move): "restartOnSource", "setAside" and
   * "restoreAsideOnSource" are the source's, the others ("discardStaging", "setAsideOnTarget", "removeCopies",
   * "removeTargetContainer") the target's.
   */
  pending: string[];
  /** The user may confirm (delete the copy left behind) now. */
  canConfirm: boolean;
  /** The user may go back to the state before the move now. */
  canRevert: boolean;
  /**
   * The user (nodes.manage) may give up a confirmation or a going back that
   * keeps failing (POST /api/servers/<id>/move/give-up).
   */
  canGiveUp: boolean;
  /**
   * The user (nodes.manage) may have the folder on the target set aside
   * anyway, after a going back stopped as it lost the move's mark
   * (MOVE_MARK_MISSING): POST /api/servers/<id>/move/mark-again.
   */
  canMarkAgain: boolean;
  /** What a given-up confirmation left on a host, for an admin to remove by hand. */
  givenUp: { host: MoveHostView; folder: string | null; archives: string[]; archiveCount: number } | null;
  /**
   * The user (nodes.manage) may stop waiting for the cleanups that wait for a
   * host that cannot be reached (setting a folder aside, removing a copy):
   * POST /api/servers/<id>/move/give-up-wait. What they would have done is
   * left where it is, and listed (`waitGivenUp`).
   */
  canGiveUpWait: boolean;
  /** The hosts whose cleanups stopping to wait gives up (only with canGiveUpWait). */
  giveUpWaitHosts: MoveHostView[];
  /** Cleanups an admin stopped waiting for: what each left where, for an admin to look at there. */
  waitGivenUp: MoveWaitGivenUpView[];
  /**
   * After going back: the backups of the server made on the target while it
   * was there, which stayed there. Null when there are none, or the user
   * decided (POST /api/servers/<id>/move/target-backups).
   */
  targetBackups: MoveTargetBackupsView | null;
  /** Part of an "empty this host" run. */
  runId: string | null;
  /** What players type to reach the server: on its source before the move, on its target after it. */
  address: MoveAddressView;
  /** The target as the move finds it: whether it routes by name, and whether the server's name there is another's. */
  target: MoveTargetView;
}

/**
 * What players type to reach a server (a name under the host's players'
 * domain, or the host's address and a port): before a move, on its source,
 * and after it, on its target. Null where nothing is known to type: no domain,
 * no address, or a port not given yet.
 */
export interface MoveAddressView {
  before: string | null;
  after: string | null;
}

export interface MoveTargetView {
  /**
   * "on": a server reached by name keeps its name there (or takes another);
   * "off" (no players' domain) or "needs-update" (its runner cannot route): it
   * gets a port of its own there, which the move needs.
   */
  routing: "on" | "off" | "needs-update";
  /** The name the server would have there is another server's (409 ROUTE_NAME_TAKEN): another is needed. */
  nameTaken: boolean;
}

/**
 * GET /api/servers/<id>/move?to=<host>[&name=<name>][&port=<port>] (the
 * project's owner or an admin): what a move there would give, before it
 * starts. `name` is the name asked for there, `port` the game port.
 */
export interface MovePreview {
  address: MoveAddressView;
  target: MoveTargetView;
}

/** POST /api/servers/<id>/move */
export interface MoveRequest {
  /** "local" or a node's id. */
  to: string;
  /** Seconds of chat warning before the stop; 0 or absent: none. At most 300. */
  warnSeconds?: number;
  /**
   * Another game port on the target, when the server's own is taken there;
   * needed (400 PORT_NEEDED) for a server reached by name moving to a host
   * that does not route by name.
   */
  port?: number;
  /** The name a server reached by name gets on a host that routes, when its own is taken there. */
  route?: { name: string };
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
  /** Why it was skipped or failed (English): the detail behind `reasonCode`. */
  reason: string | null;
  /** Why, as a code the page translates (the move codes of MoveView.errorCode, and the run's own). */
  reasonCode: string | null;
  reasonParams: Record<string, string | number> | null;
  /** Where its copy waits for the confirmation: this host (a moved server), or the target (one that went back). */
  left: "source" | "target" | null;
  /** The run's confirmation could not confirm this item yet. */
  confirmBlocked: { code: "CLEANUP_PENDING" | "HOST_UNREACHABLE" | "CONFIRM_FAILED"; detail: string | null } | null;
  /**
   * Skipped as its game port is taken on the target, after the run ended: it
   * can move there with another one (POST /api/nodes/<id>/empty/port);
   * `reasonParams.free` is a free one to offer, when one was found.
   */
  canPickPort: boolean;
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
