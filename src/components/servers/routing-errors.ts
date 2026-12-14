import type { TFunction } from "@/lib/i18n";

/** The codes of the routing pages that have a text of their own (`servers.routing.errors.*`). */
const CODES = new Set([
  "KEPT_BY_ROUTING",
  "ROUTING_OFF",
  "ROUTING_NEEDS_UPDATE",
  "ROUTE_NAME_INVALID",
  "ROUTE_NAME_TAKEN",
  "ROUTES_FULL",
  "ROUTE_CONTAINER_NAME",
  "SERVER_RUNNING",
  "SERVER_MOVING",
  "SERVER_CHANGED",
  "HOST_UNREACHABLE",
]);

/**
 * The user's words for an error code of the routing pages, or null for a code
 * with none (the page then shows the server's text). One place for the
 * Connection section, the settings, both wizards, the add-ons tab and the
 * router buttons.
 */
export function routingCodeText(t: TFunction, code: string | undefined): string | null {
  return code && CODES.has(code) ? t(`servers.routing.errors.${code}`) : null;
}
