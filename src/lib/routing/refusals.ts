import { RouteNameHeldError, RouteQuotaError } from "@/lib/api/errors";

/**
 * The refusals of a create that a wizard shows in its own words, so the
 * server action passes their code on instead of throwing the server's text.
 */
export const CREATE_ROUTING_CODES: ReadonlySet<string> = new Set([
  "ROUTE_NAME_INVALID",
  "ROUTE_NAME_TAKEN",
  "ROUTE_NAME_HELD",
  "ROUTE_QUOTA",
  "ROUTES_FULL",
  "ROUTE_CONTAINER_NAME",
  "ROUTING_OFF",
  "ROUTING_NEEDS_UPDATE",
]);

/**
 * A create's refusal as the server action passes it on: its code, and the
 * limit or the time its words name; with the quota, how many of the project's
 * names are held for it (none: its words offer no way out through one), and
 * whether a name given up is held at all (not: giving one up frees a place).
 */
export interface CreateRefusal {
  refusal: string;
  limit?: number;
  held?: number;
  holds?: boolean;
  until?: string;
}

/** The refusal for the wizard, or null for an error that is none of CREATE_ROUTING_CODES. */
export function createRefusalOf(err: unknown): CreateRefusal | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !CREATE_ROUTING_CODES.has(code)) return null;
  return {
    refusal: code,
    ...(err instanceof RouteQuotaError ? { limit: err.limit, held: err.held, holds: err.holds } : {}),
    ...(err instanceof RouteNameHeldError ? { until: err.until.toISOString() } : {}),
  };
}
