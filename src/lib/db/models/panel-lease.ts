import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * The panel process that runs against this database: one document.
 *
 * The panel is one process: runner sessions, the order outbox, node
 * presence and the locks of folder names and ports live in its memory. A
 * second process on the same database would split them, so a process takes
 * this lease at its start and keeps it with a heartbeat; one that finds it
 * held by another process, not run out, does not start (panel-lease.ts).
 * A lease that was not renewed for its time runs out, so a crashed panel's
 * frees itself.
 */
export interface IPanelLease extends Document<string> {
  /** Always "panel": there is one. */
  _id: string;
  /** A random id of the process that holds it. */
  holder: string;
  host: string;
  pid: number;
  since: Date;
  /** The lease runs out here, unless its holder renewed it before. */
  expiresAt: Date;
}

const PanelLeaseSchema = new Schema<IPanelLease>(
  {
    _id: { type: String, required: true },
    holder: { type: String, required: true },
    host: { type: String, required: true },
    pid: { type: Number, required: true },
    since: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

export const PanelLeaseModel: Model<IPanelLease> =
  mongoose.models.PanelLease || mongoose.model<IPanelLease>("PanelLease", PanelLeaseSchema);
