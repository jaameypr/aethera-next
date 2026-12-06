import mongoose, { Schema, type Document, type Model } from "mongoose";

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
  /** Failed; the server is on its source. `pending` may still hold cleanups. */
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
  /** Take the server's folder the move put in place on the target back out. */
  "withdrawPlaced",
  /** Remove the backup copies the move made on the target. */
  "removeCopies",
  /** Remove the server's container on the target: it was started there and the move went back. */
  "removeTargetContainer",
  /** Start the server on its source again: the move had stopped it. */
  "restartOnSource",
  /** Set the source's folder aside (the move ended while the source was away). */
  "setAside",
] as const;
export type MoveCleanup = (typeof MOVE_CLEANUPS)[number];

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
  /** The game port the server gets on the target, when the user picked another one. */
  port?: number;
  /** Its game port before the move (set with `port`). */
  previousPort?: number;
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
