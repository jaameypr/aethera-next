import "server-only";

import { connectDB } from "@/lib/db/connection";
import { SystemSettingsModel, type ISystemSettings } from "@/lib/db/models/system-settings";
import { ProjectLogModel } from "@/lib/db/models/project-log";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { HttpError } from "@/lib/api/errors";
import { ROUTES_MAX } from "@/host/rules/routing";

/**
 * The limits of hostname routing per project (issue #94), settings of the
 * panel's (admin.system) on its "system" record:
 *
 * - the quota: how many route names one project may have on one host (its
 *   routed servers, those on their way there with a name, names a move keeps
 *   for it there, and names held for it there). 0: no project may route there.
 * - the hold: how many hours a name a project gave up stays held for it on
 *   that host. 0: a name is free again at once.
 */

export const ROUTE_QUOTA_DEFAULT = 20;
/** A host takes ROUTES_MAX routes in all: one project never needs more. */
export const ROUTE_QUOTA_MAX = ROUTES_MAX;
export const ROUTE_HOLD_HOURS_DEFAULT = 24;
/** Thirty days: a name held longer would be a name taken. */
export const ROUTE_HOLD_HOURS_MAX = 720;

export const ROUTE_LIMIT_INVALID = "ROUTE_LIMIT_INVALID";

export interface RouteLimits {
  quota: number;
  holdHours: number;
}

function valid(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/** The limits in force: the stored ones, the default for one not set (or one the panel would refuse). */
export async function getRouteLimits(): Promise<RouteLimits> {
  await connectDB();
  const doc = await SystemSettingsModel.findOne({ key: "system" })
    .select("routeQuota routeHoldHours")
    .lean<Pick<ISystemSettings, "routeQuota" | "routeHoldHours">>();
  return {
    quota: valid(doc?.routeQuota, ROUTE_QUOTA_MAX) ? doc!.routeQuota! : ROUTE_QUOTA_DEFAULT,
    holdHours: valid(doc?.routeHoldHours, ROUTE_HOLD_HOURS_MAX) ? doc!.routeHoldHours! : ROUTE_HOLD_HOURS_DEFAULT,
  };
}

function invalid(): HttpError {
  return new HttpError(
    400,
    `The quota is a whole number from 0 to ${ROUTE_QUOTA_MAX}, the hold a whole number of hours from 0 to ${ROUTE_HOLD_HOURS_MAX}`,
    ROUTE_LIMIT_INVALID,
  );
}

/** `{ quota?, holdHours? }`, at least one, nothing else (400 ROUTE_LIMIT_INVALID). */
export function parseRouteLimits(value: unknown): Partial<RouteLimits> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) throw invalid();
  const change: Partial<RouteLimits> = {};
  for (const [key, v] of entries) {
    if (key === "quota" && valid(v, ROUTE_QUOTA_MAX)) change.quota = v;
    else if (key === "holdHours" && valid(v, ROUTE_HOLD_HOURS_MAX)) change.holdHours = v;
    else throw invalid();
  }
  return change;
}

/**
 * Stores a change of the limits (parseRouteLimits); the next check uses it.
 * With an actor, a change is written to the nodes log (ROUTE_LIMITS_CHANGED).
 * Returns the limits in force.
 */
export async function setRouteLimits(value: unknown, actorId?: string): Promise<RouteLimits> {
  const change = parseRouteLimits(value);
  await connectDB();
  const before = await getRouteLimits();
  await SystemSettingsModel.updateOne(
    { key: "system" },
    {
      $set: {
        ...(change.quota !== undefined ? { routeQuota: change.quota } : {}),
        ...(change.holdHours !== undefined ? { routeHoldHours: change.holdHours } : {}),
      },
    },
    { upsert: true, runValidators: true },
  );
  const after = await getRouteLimits();
  if (actorId && (after.quota !== before.quota || after.holdHours !== before.holdHours)) {
    await ProjectLogModel.create({
      projectKey: NODES_LOG_KEY,
      action: "ROUTE_LIMITS_CHANGED",
      actor: actorId,
      details: { quota: after.quota, holdHours: after.holdHours },
    });
  }
  return after;
}
