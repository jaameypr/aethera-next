import type { TFunction } from "@/lib/i18n";

/** The codes of the routing pages that have a text of their own (`servers.routing.errors.*`). */
const CODES = new Set([
  "KEPT_BY_ROUTING",
  "ROUTING_OFF",
  "ROUTING_NEEDS_UPDATE",
  "ROUTE_NAME_INVALID",
  "ROUTE_NAME_TAKEN",
  "ROUTE_NAME_HELD",
  "ROUTE_QUOTA",
  "ROUTES_FULL",
  "ROUTE_CONTAINER_NAME",
  "SERVER_RUNNING",
  "SERVER_MOVING",
  "SERVER_CHANGED",
  "SERVER_STARTING",
  "HOST_UNREACHABLE",
]);

/**
 * What a refusal names besides its code: the quota (ROUTE_QUOTA; `rename`
 * when a rename was refused, whose old name would be held too; `held`, how
 * many of the project's names are held for it; `holds`, false when a name
 * given up is not held at all), the end of a hold (ROUTE_NAME_HELD, ISO time).
 */
export interface RoutingRefusalFacts {
  limit?: unknown;
  until?: unknown;
  rename?: unknown;
  held?: unknown;
  holds?: unknown;
}

/** A time as the user reads it, in their browser's time zone; the text as it came for one that is no time. */
export function untilText(value: unknown): string {
  if (typeof value !== "string") return "?";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(at);
}

/** The values a refusal's words name, from what the panel sent along. */
export function routingRefusalParams(facts: RoutingRefusalFacts | null | undefined): Record<string, string> {
  return {
    limit: typeof facts?.limit === "number" ? String(facts.limit) : "?",
    until: untilText(facts?.until),
  };
}

/**
 * The user's words for an error code of the routing pages, or null for a code
 * with none (the page then shows the server's text). One place for the
 * Connection section, the settings, both wizards, the add-ons tab and the
 * router buttons.
 * `facts`: what the refusal sent along (its limit, until when a name is held).
 */
export function routingCodeText(
  t: TFunction,
  code: string | undefined,
  facts?: RoutingRefusalFacts | null,
): string | null {
  if (!code || !CODES.has(code)) return null;
  // A rename at the quota: why a rename, which keeps the number of names in use, is refused.
  let key = code === "ROUTE_QUOTA" && facts?.rename === true ? "ROUTE_QUOTA_RENAME" : code;
  // With no name held for the project, no way out goes through one: a text without them.
  // With a hold time of 0 a name given up is not held either: its place is free at once.
  if (code === "ROUTE_QUOTA" && facts?.held === 0) {
    key = key === "ROUTE_QUOTA" && facts.holds === false ? "ROUTE_QUOTA_NO_HOLDS" : `${key}_NONE_HELD`;
  }
  return t(`servers.routing.errors.${key}`, routingRefusalParams(facts));
}
