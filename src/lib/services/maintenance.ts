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
 *
 * When the read at start fails, nothing can be changed until a read (or a
 * change made here) succeeds: the panel does not know whether it is in
 * maintenance, so it does as if it were.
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
  /** A read was tried and failed, and none has succeeded since: changes are refused. */
  unknown?: boolean;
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

const TEXT: Record<MaintenanceReason | "unknown", string> = {
  move: "The panel is in maintenance while it moves to another machine. Nothing can be changed until an admin ends it.",
  restored:
    "The panel was moved to this machine and is in maintenance until an admin has checked the report. Nothing can be changed until then.",
  resumed:
    "The panel was started again after a move and is in maintenance until an admin ends it. Nothing can be changed until then.",
  unknown:
    "The panel could not read whether it is in maintenance. Nothing can be changed until it can; try again in a moment.",
};

export class MaintenanceError extends HttpError {
  constructor(reason: MaintenanceReason | "unknown") {
    super(503, TEXT[reason], MAINTENANCE);
    this.name = "MaintenanceError";
  }
}

/** Why changes are refused now: the maintenance in force, "unknown" while it could not be read; or null. */
function refusedFor(): MaintenanceReason | "unknown" | null {
  const c = cache();
  if (c.value) return c.value.reason;
  return c.unknown ? "unknown" : null;
}

/** Throws a 503 while the panel is in maintenance, or does not know whether it is. */
export function assertNotInMaintenance(): void {
  const reason = refusedFor();
  if (reason) throw new MaintenanceError(reason);
}

/** The answer a route gives while in maintenance (or while that is not known), or null to go on. */
export function maintenanceResponse(): Response | null {
  const reason = refusedFor();
  if (!reason) return null;
  return Response.json({ error: TEXT[reason], code: MAINTENANCE }, { status: 503 });
}

const RETRY_MS = 5_000;

/**
 * Reads the state from the database. Called at start, before the panel
 * serves requests. If the database cannot be read, it tries again in the
 * background until it can; until then nothing can be changed (unless it was
 * read or written before).
 */
export async function loadMaintenance(): Promise<void> {
  try {
    await connectDB();
    const doc = await PanelMoveModel.findOne({ key: "panel" }).select("maintenance").lean();
    const c = cache();
    c.value = fromRecord(doc?.maintenance);
    c.loaded = true;
    c.unknown = false;
  } catch (err) {
    const c = cache();
    if (!c.loaded) c.unknown = true;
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
  c.unknown = false;
  return c.value;
}

/** Forget what was read (tests). */
export function forgetMaintenance(): void {
  globalThis.aetheraMaintenance = undefined;
  clearTimeout(globalThis.aetheraMaintenanceRetry);
  globalThis.aetheraMaintenanceRetry = undefined;
}
