import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * Moving the panel to another machine (design 6.9): one document, key
 * "panel", in the collection `panelmoves`.
 *
 * The panel writes `maintenance` and `prepared`. The shell scripts write the
 * rest with mongosh, so the field names here are what they use:
 *
 * - `aethera-migrate export` sets `exported` before it stops the database;
 *   the bundle carries the same `bundleId`, and the restore checks it to
 *   prove the database it unpacked is the bundle's.
 * - `install.sh --restore` sets `restore` and `maintenance` (reason
 *   "restored") before the panel first starts on the new machine.
 * - `aethera-migrate resume` sets `maintenance.reason` to "resumed".
 */

export type MaintenanceReason = "move" | "restored" | "resumed";

export interface IMaintenance {
  since: Date;
  reason: MaintenanceReason;
  by?: mongoose.Types.ObjectId | null;
}

export interface IPreparedMove {
  at: Date;
  by: mongoose.Types.ObjectId;
  address: { mode: "same" | "new"; url?: string | null; issuedAt?: number | null };
  /** The new address, signed with the panel's key (base64url JSON and signature), for nodes that connect later. */
  announcement?: { announcement: string; sig: string } | null;
  servers: "nodes" | "include-local";
  leftovers: { name: string; travels: boolean }[];
  /** Nodes that took the new address, by id. */
  announcedTo: string[];
  panelVersion: string;
}

export interface IRestoreRecord {
  at: Date;
  bundleId: string;
  bundleCreatedAt: Date;
  panelVersion: string;
  fromGeneration: number;
  generation: number;
  includeLocalServers: boolean;
  localHostOff: boolean;
  /**
   * The counts the export took from the old database (counts.json of the
   * bundle): a number per kind, and `userFileExpiries`, when each upload
   * expires (ms), since uploads expire on their own.
   */
  counts: Record<string, unknown>;
  /** What the restore put in place, piece by piece, and what it did not find afterwards. */
  pieces: { piece: string; files: number; bytes: number; missing: number }[];
  /** Module images that were in the bundle (module ids). */
  images: string[];
  /** Repairs the panel made on its first start on the new machine. */
  repairs?: {
    startedAt: Date;
    at?: Date | null;
    containerIdsCleared: number;
    modules: { moduleId: string; result: "image" | "rebuilt" | "pulled" | "failed"; message?: string | null }[];
  } | null;
  endedAt?: Date | null;
  endedBy?: mongoose.Types.ObjectId | null;
}

export interface IPanelMove extends Document {
  key: string;
  maintenance?: IMaintenance | null;
  prepared?: IPreparedMove | null;
  exported?: { bundleId: string; at: Date } | null;
  restore?: IRestoreRecord | null;
}

const PanelMoveSchema = new Schema<IPanelMove>(
  {
    key: { type: String, required: true, unique: true, enum: ["panel"] },
    maintenance: { type: Schema.Types.Mixed, default: null },
    prepared: { type: Schema.Types.Mixed, default: null },
    exported: { type: Schema.Types.Mixed, default: null },
    restore: { type: Schema.Types.Mixed, default: null },
  },
  { collection: "panelmoves", minimize: false },
);

export const PanelMoveModel: Model<IPanelMove> =
  mongoose.models.PanelMove || mongoose.model<IPanelMove>("PanelMove", PanelMoveSchema);
