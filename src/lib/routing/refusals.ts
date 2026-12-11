/**
 * The refusals of a create that a wizard shows in its own words, so the
 * server action passes their code on instead of throwing the server's text.
 */
export const CREATE_ROUTING_CODES: ReadonlySet<string> = new Set([
  "ROUTE_NAME_INVALID",
  "ROUTE_NAME_TAKEN",
  "ROUTES_FULL",
  "ROUTE_CONTAINER_NAME",
  "ROUTING_OFF",
  "ROUTING_NEEDS_UPDATE",
]);
