import mongoose, { Schema, type Document, type Model } from "mongoose";
import type { ProxyKind } from "./server";

/**
 * A server's move from one host to another (design 6.7), and the record the
 * panel works from: each step is written down before the next one starts,
 * so a panel that restarts finds where a move was and ends it in a known
 * state (see server-move.service, settleMoves).
 *
 * Hosts are named by their id: "local" for the panel's own machine, a
 * node's id otherwise.
 */

export const MOVE_STATES = [
  /** On its way: the steps run. */
  "moving",
  /**
   * Failed; the server is on its source. `pending` may still hold cleanups.
   * One that went back once its folder was in place on the target set that
   * folder aside there (`asideOnTarget`): it waits for a confirmation.
   */
  "failed",
  /** On its target and running there if it ran; the source copy waits for a confirm. */
  "moved",
  /** On its way back to the state before the move (until confirmed). */
  "reverting",
  /** Back on its source; what the target had waits for a confirm. */
  "reverted",
  /** Confirmed: the copy left behind is being removed. */
  "confirming",
  /** Confirmed, and the copy left behind is gone. */
  "confirmed",
] as const;
export type MoveState = (typeof MOVE_STATES)[number];

export const MOVE_STEPS = [
  /** Waits for its turn: at most MOVES_PER_NODE moves per node copy at a time. */
  "queued",
  "marked",
  "stopping",
  "listing",
  "copying",
  "verifying",
  "backups",
  "switching",
  "switched",
  "placed",
  "starting",
  "settingAside",
  "done",
  // Back to the state before the move.
  "revertStopping",
  "revertSwitching",
  "revertRestoring",
  "revertSettingAside",
  "revertStarting",
  // A failed start on the target, or a failure after the switch: back to the source.
  "returning",
] as const;
export type MoveStep = (typeof MOVE_STEPS)[number];

/** Cleanups a failed or ended move still owes a host that could not be reached. */
export const MOVE_CLEANUPS = [
  /** Remove the move's folder on the target (what receiveServer wrote). */
  "discardStaging",
  /** Set the server's folder the move put in place on the target aside there (the move went back). */
  "setAsideOnTarget",
  /** Remove the backup copies the move made on the target. */
  "removeCopies",
  /** Remove the server's container on the target: it was started there and the move went back. */
  "removeTargetContainer",
  /** Start the server on its source again: the move had stopped it. */
  "restartOnSource",
  /** Set the source's folder aside (the move ended while the source was away). */
  "setAside",
  /**
   * Put the source's folder back from aside (the move went back after it was
   * set aside, and the source was away or putting it back failed). Keeps the
   * server marked meanwhile: nothing makes an empty folder in its place.
   */
  "restoreAsideOnSource",
] as const;
export type MoveCleanup = (typeof MOVE_CLEANUPS)[number];

/** At most this many moves per node copy at a time (as source or target); the rest wait in order. */
export const MOVES_PER_NODE = 2;

/**
 * Moves the self-update waits for: those whose work a restart of the panel
 * would cut. One that waits for a host to come back, or a confirmation or
 * going back that keeps failing and is tried again, goes on after a restart.
 * Also one that went back and whose target's backups are being moved back
 * now (an archive is cut off in the middle of its copy).
 */
export const MOVES_IN_FLIGHT = {
  $or: [
    { state: { $in: ["moving", "reverting", "confirming"] as const }, waitingFor: null, error: null },
    { targetBackupsMoving: { $exists: true } },
  ],
};

/** One backup archive of the server, and where the move puts it. */
export interface IMoveBackup {
  backupId: mongoose.Types.ObjectId;
  /** The record's host and path before the move (host "local" for the panel's machine). */
  fromHost: string;
  fromPath: string;
  /** Where the archive is on the target, as the record will keep it. */
  toHost: string;
  toPath: string;
  size?: number;
  sha256?: string;
  /** The copy on the target was made and checked: it is the move's own. */
  copied: boolean;
}

export interface IServerMove extends Document {
  _id: mongoose.Types.ObjectId;
  serverId: mongoose.Types.ObjectId;
  projectKey: string;
  identifier: string;
  serverName: string;
  from: string;
  to: string;
  startedBy: mongoose.Types.ObjectId;
  /** The run of "empty this host" the move is part of. */
  runId?: mongoose.Types.ObjectId;
  state: MoveState;
  step: MoveStep;
  /** The panel process that drives it; another one finds it interrupted. */
  driver?: string;
  /** Seconds of chat warning before the stop (0: none). */
  warnSeconds: number;
  /**
   * The game port the server gets on the target: one the user picked for a
   * server whose own is taken there, or the one a server reached by name gets
   * on a host that does not route.
   */
  port?: number;
  /** Its game port before the move (kept by every move since hostname routing; before, only with `port`). */
  previousPort?: number;
  /** The route it gets on the target: its name there, on a host that routes (none: its route is dropped). */
  route?: { name: string } | null;
  /** Its route before the move, when it was reached by name: what going back or returning puts back. */
  previousRoute?: { name: string };
  /**
   * The PROXY kind the source's folder may have set up before the move (the
   * server's `proxySetUp` then): owed again once going back or returning puts
   * the server on that folder, whatever a deploy on the target turned off there.
   */
  previousProxySetUp?: ProxyKind;
  /**
   * The other PROXY kinds the source's folder may have on (the server's
   * `proxyStillOn` then): owed again with `previousProxySetUp`.
   */
  previousProxyStillOn?: ProxyKind[];
  /**
   * What the server had on the target when going back began (its name there,
   * or none, and its game port): what giving the going back up puts back. The
   * target keeps that name for it meanwhile.
   */
  targetRoute?: { name: string };
  targetPort?: number;
  /** The game port asked for going back, its own being taken on the source then (revertMove). */
  backPort?: number;
  wasRunning: boolean;
  /** The move stopped the server (so a failure starts it again on the source). */
  stoppedByMove: boolean;
  /** The server's folder on the source, by its name there (as locate says). */
  sourceFolder?: string;
  /** What the source listed. */
  listing?: {
    digest: string;
    files: number;
    folders: number;
    links: number;
    bytes: number;
    parts: { name: string; digest: string }[];
  };
  backups: IMoveBackup[];
  /** The move's folder was put in place as the server's on the target. */
  placed: boolean;
  /** The server was started on the target (a container of it may be there). */
  startedOnTarget?: boolean;
  /** Its container on the target, when the move went back to the source. */
  targetContainerId?: string;
  /** The source's folder was set aside (as the copy left behind). */
  asideOnSource: boolean;
  /** After a revert: the target's folder was set aside. */
  asideOnTarget: boolean;
  /** Bytes of the copy left behind (folder and backup archives), as counted when it was left. */
  leftBytes?: number;
  /** Ran on the target when it was reverted. */
  ranAtRevert?: boolean;
  pending: MoveCleanup[];
  error?: string;
  /** Why it failed, as a code the page translates (MoveView.errorCode). */
  errorCode?: string;
  errorParams?: Record<string, string | number>;
  /** After a failure the server could not be started again on its source. */
  notRestarted?: boolean;
  /**
   * Why it was not started again, where the page has words of its own:
   * ROUTER_PORT (its own port 25565 is the source's router's now).
   */
  notRestartedCode?: string;
  /** The port keys it went back to the source without: another server reserved them there meanwhile. */
  portsLeftOut?: string[];
  /** Past the switch, the move waits for this host (its id) to be reachable again. */
  waitingFor?: string;
  /** What a confirmation that was given up left on a host, for an admin to remove by hand. */
  givenUp?: { host: string; folder: string | null; archives: string[] };
  /** Cleanups an admin stopped waiting for (giveUpWait), and what each left on its host. */
  waitGivenUp?: {
    cleanup: MoveCleanup;
    host: string;
    folder: string | null;
    archives: string[];
    at: Date;
    by: mongoose.Types.ObjectId;
  }[];
  /**
   * When the server ended on its source again, to stay there: going back
   * ended (also given up past its switch), or a failure past the switch
   * returned it. What the target got meanwhile (#69) is from before it.
   */
  backOnSourceAt?: Date;
  /** After going back: the backups made on the target meanwhile stay there, as the user decided. */
  targetBackupsKept?: boolean;
  /**
   * Backups made on the target that moving them back could not move, and
   * why. `left`: where a copy of one may be left (on the source or the
   * target), said until the user dismisses it.
   */
  targetBackupsFailed?: { backupId: mongoose.Types.ObjectId; name: string; error: string; left?: string }[];
  /**
   * The claim of the panel process that moves them back now (its driver
   * token, and `run`: which of its moving back), and the archive it is at:
   * what a process that stopped in the middle of one may have left
   * (settleMoves lists it).
   */
  targetBackupsMoving?: {
    by: string;
    run?: string;
    at: Date;
    current?: { backupId: mongoose.Types.ObjectId; name: string; from: string; to: string };
  };
  givenUpBy?: mongoose.Types.ObjectId;
  /** The last lines of a start that failed on the target. */
  logLines?: string[];
  confirmedBy?: mongoose.Types.ObjectId;
  confirmedAt?: Date;
  revertedBy?: mongoose.Types.ObjectId;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const MoveBackupSchema = new Schema<IMoveBackup>(
  {
    backupId: { type: Schema.Types.ObjectId, required: true },
    fromHost: { type: String, required: true },
    fromPath: { type: String, required: true },
    toHost: { type: String, required: true },
    toPath: { type: String, required: true },
    size: { type: Number },
    sha256: { type: String },
    copied: { type: Boolean, default: false },
  },
  { _id: false },
);

const ServerMoveSchema = new Schema<IServerMove>(
  {
    serverId: { type: Schema.Types.ObjectId, required: true, index: true },
    projectKey: { type: String, required: true },
    identifier: { type: String, required: true },
    serverName: { type: String, required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    startedBy: { type: Schema.Types.ObjectId, required: true },
    runId: { type: Schema.Types.ObjectId, index: true },
    state: { type: String, enum: MOVE_STATES, required: true, index: true },
    step: { type: String, enum: MOVE_STEPS, required: true },
    driver: { type: String },
    warnSeconds: { type: Number, default: 0 },
    port: { type: Number },
    previousPort: { type: Number },
    route: { type: new Schema({ name: { type: String, required: true } }, { _id: false }), default: undefined },
    previousRoute: { type: new Schema({ name: { type: String, required: true } }, { _id: false }), default: undefined },
    previousProxySetUp: { type: String, enum: ["paper", "fabric", "neoforge"] },
    previousProxyStillOn: { type: [{ type: String, enum: ["paper", "fabric", "neoforge"] }], default: undefined },
    targetRoute: { type: new Schema({ name: { type: String, required: true } }, { _id: false }), default: undefined },
    targetPort: { type: Number },
    backPort: { type: Number },
    wasRunning: { type: Boolean, default: false },
    stoppedByMove: { type: Boolean, default: false },
    sourceFolder: { type: String },
    listing: {
      type: new Schema(
        {
          digest: { type: String, required: true },
          files: { type: Number, required: true },
          folders: { type: Number, required: true },
          links: { type: Number, required: true },
          bytes: { type: Number, required: true },
          parts: { type: [{ _id: false, name: String, digest: String }], default: [] },
        },
        { _id: false },
      ),
      default: undefined,
    },
    backups: { type: [MoveBackupSchema], default: [] },
    placed: { type: Boolean, default: false },
    startedOnTarget: { type: Boolean },
    targetContainerId: { type: String },
    asideOnSource: { type: Boolean, default: false },
    asideOnTarget: { type: Boolean, default: false },
    leftBytes: { type: Number },
    ranAtRevert: { type: Boolean },
    pending: { type: [{ type: String, enum: MOVE_CLEANUPS }], default: [] },
    error: { type: String },
    errorCode: { type: String },
    errorParams: { type: Schema.Types.Mixed },
    notRestarted: { type: Boolean },
    notRestartedCode: { type: String },
    portsLeftOut: { type: [String], default: undefined },
    waitingFor: { type: String },
    givenUp: {
      type: new Schema(
        { host: { type: String, required: true }, folder: { type: String }, archives: { type: [String], default: [] } },
        { _id: false },
      ),
      default: undefined,
    },
    givenUpBy: { type: Schema.Types.ObjectId },
    waitGivenUp: {
      type: [
        new Schema(
          {
            cleanup: { type: String, enum: MOVE_CLEANUPS, required: true },
            host: { type: String, required: true },
            folder: { type: String, default: null },
            archives: { type: [String], default: [] },
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    backOnSourceAt: { type: Date },
    targetBackupsKept: { type: Boolean },
    targetBackupsFailed: {
      type: [
        new Schema(
          {
            backupId: { type: Schema.Types.ObjectId, required: true },
            name: { type: String, required: true },
            error: { type: String, required: true },
            left: { type: String },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    targetBackupsMoving: {
      type: new Schema(
        {
          by: { type: String, required: true },
          run: { type: String },
          at: { type: Date, required: true },
          current: {
            type: new Schema(
              {
                backupId: { type: Schema.Types.ObjectId, required: true },
                name: { type: String, required: true },
                from: { type: String, required: true },
                to: { type: String, required: true },
              },
              { _id: false },
            ),
            default: undefined,
          },
        },
        { _id: false },
      ),
      default: undefined,
    },
    logLines: { type: [String], default: undefined },
    confirmedBy: { type: Schema.Types.ObjectId },
    confirmedAt: { type: Date },
    revertedBy: { type: Schema.Types.ObjectId },
    finishedAt: { type: Date },
  },
  { timestamps: true },
);

export const ServerMoveModel: Model<IServerMove> =
  mongoose.models.ServerMove || mongoose.model<IServerMove>("ServerMove", ServerMoveSchema);
