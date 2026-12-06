import "server-only";

import { HttpError } from "@/lib/api/errors";
import { connectDB } from "@/lib/db/connection";
import { PanelMoveModel, type IMaintenance, type MaintenanceReason } from "@/lib/db/models/panel-move";
import type { MaintenanceNotice } from "@/lib/panel-move/types";

/**
 * Maintenance (design 6.9): while a move of the panel is prepared, and after
 * a restore until an admin has looked at the report, nothing can be changed.
 * Runners stay connected; users see a notice.
 *
 * The state is a field of the PanelMove document. The panel is one process,
 * so it is read from the database once at start (instrumentation) and then
 * kept here; every change goes through setMaintenance, which writes both.
 * Asking costs no database call, so every request that would change
 * something can ask.
 */

export interface MaintenanceState {
  since: Date;
  reason: MaintenanceReason;
  by: string | null;
}

interface Cache {
  /** The database was read (or written) by this process. */
  loaded: boolean;
  value: MaintenanceState | null;
}

declare global {
  var aetheraMaintenance: Cache | undefined;
  var aetheraMaintenanceRetry: ReturnType<typeof setTimeout> | undefined;
}

function cache(): Cache {
  return (globalThis.aetheraMaintenance ??= { loaded: false, value: null });
}

function fromRecord(record: IMaintenance | null | undefined): MaintenanceState | null {
  if (!record || !record.since || !record.reason) return null;
  return {
    since: new Date(record.since),
    reason: record.reason,
    by: record.by ? String(record.by) : null,
  };
}

/** The maintenance in force, or null. */
export function maintenanceNow(): MaintenanceState | null {
  return cache().value;
}

/** What the pages show: when maintenance began and why. */
export function getMaintenanceNotice(): MaintenanceNotice | null {
  const m = maintenanceNow();
  return m ? { since: m.since.toISOString(), reason: m.reason } : null;
}

export const MAINTENANCE = "MAINTENANCE";

const TEXT: Record<MaintenanceReason, string> = {
  move: "The panel is in maintenance while it moves to another machine. Nothing can be changed until an admin ends it.",
  restored:
    "The panel was moved to this machine and is in maintenance until an admin has checked the report. Nothing can be changed until then.",
  resumed:
    "The panel was started again after a move and is in maintenance until an admin ends it. Nothing can be changed until then.",
};

export class MaintenanceError extends HttpError {
  constructor(reason: MaintenanceReason) {
    super(503, TEXT[reason], MAINTENANCE);
    this.name = "MaintenanceError";
  }
}

/** Throws a 503 while the panel is in maintenance. */
export function assertNotInMaintenance(): void {
  const m = maintenanceNow();
  if (m) throw new MaintenanceError(m.reason);
}

/** The answer a route gives while in maintenance, or null to go on. */
export function maintenanceResponse(): Response | null {
  const m = maintenanceNow();
  if (!m) return null;
  return Response.json({ error: TEXT[m.reason], code: MAINTENANCE }, { status: 503 });
}

const RETRY_MS = 5_000;

/**
 * Reads the state from the database. Called at start, before the panel
 * serves requests. If the database cannot be read, it tries again in the
 * background until it can.
 */
export async function loadMaintenance(): Promise<void> {
  try {
    await connectDB();
    const doc = await PanelMoveModel.findOne({ key: "panel" }).select("maintenance").lean();
    const c = cache();
    c.value = fromRecord(doc?.maintenance);
    c.loaded = true;
  } catch (err) {
    console.error("[maintenance] Could not read whether the panel is in maintenance; trying again:", err);
    clearTimeout(globalThis.aetheraMaintenanceRetry);
    globalThis.aetheraMaintenanceRetry = setTimeout(() => void loadMaintenance(), RETRY_MS);
    globalThis.aetheraMaintenanceRetry.unref?.();
  }
}

/** Starts or ends maintenance: in the database first, then here. */
export async function setMaintenance(
  value: { reason: MaintenanceReason; by: string | null } | null,
): Promise<MaintenanceState | null> {
  await connectDB();
  const record: IMaintenance | null = value
    ? { since: new Date(), reason: value.reason, by: (value.by as unknown as IMaintenance["by"]) ?? null }
    : null;
  await PanelMoveModel.updateOne({ key: "panel" }, { $set: { maintenance: record }, $setOnInsert: { key: "panel" } }, { upsert: true });
  const c = cache();
  c.value = fromRecord(record);
  c.loaded = true;
  return c.value;
}

/** Forget what was read (tests). */
export function forgetMaintenance(): void {
  globalThis.aetheraMaintenance = undefined;
  clearTimeout(globalThis.aetheraMaintenanceRetry);
  globalThis.aetheraMaintenanceRetry = undefined;
}
