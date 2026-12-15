import type { TFunction } from "@/lib/i18n/index";
import { formatBytes } from "@/lib/formatters";

/** Moves and "empty this host": their details name hosts, the panel's machine as "local". */
const MOVE_ACTIONS = new Set([
  "SERVER_MOVED",
  "SERVER_MOVE_SOURCE_DELETED",
  "SERVER_MOVE_MARKED_AGAIN",
  "SERVER_MOVE_WAIT_GIVEN_UP",
  "SERVER_MOVE_BACKUPS_BACK",
  "SERVER_MOVE_BACKUPS_KEPT",
  "HOST_EMPTIED",
]);

/** SERVER_MOVED's `result`, when it is not "moved": the label that says what happened instead. */
const MOVE_RESULTS: Record<string, string> = {
  failed: "SERVER_MOVED_FAILED",
  reverted: "SERVER_MOVED_REVERTED",
  givenUp: "SERVER_MOVED_GIVEN_UP",
};

/** A host as logged: a node's name, or "local" for the panel's own machine. */
function hostOf(t: TFunction, value: unknown): string {
  return value == null || value === "" || value === "local" ? t("servers.hosts.local") : String(value);
}

/**
 * Render a localized activity-log label. Maps a log entry's `details` map onto
 * the `{interpolation}` placeholders used by the `activity.actions.*` strings.
 */
export function formatActivityLabel(
  t: TFunction,
  action: string,
  actorUsername: string,
  details: Record<string, unknown>,
): string {
  const move = MOVE_ACTIONS.has(action);
  const vars: Record<string, string | number> = {
    actor: actorUsername,
    // A move names its server `name` (other actions may use that key for something else).
    server: String(details.serverName ?? details.server ?? (move ? details.name : undefined) ?? ""),
    member: String(details.memberUsername ?? details.member ?? ""),
    role: String(details.role ?? ""),
    from: move ? hostOf(t, details.from) : String(details.from ?? ""),
    to: move ? hostOf(t, details.to) : String(details.to ?? ""),
    node: String(details.nodeName ?? ""),
    count: String(details.count ?? ""),
    host: hostOf(t, details.host),
    size: typeof details.bytes === "number" ? formatBytes(details.bytes, 1) : t("activity.sizeUnknown"),
    moved: String(details.moved ?? 0),
    failed: String(details.failed ?? 0),
    skipped: String(details.skipped ?? 0),
    quota: String(details.quota ?? ""),
    hours: String(details.holdHours ?? ""),
    // A route name (ROUTE_HOLD_RELEASED).
    name: String(details.name ?? ""),
    // What a confirmation left where it was (SERVER_MOVE_SOURCE_DELETED).
    stayed: Array.isArray(details.stayed) ? details.stayed.map(String).join(", ") : "",
  };
  // A move that failed, went back to the state before it, or was given up says so.
  let key =
    action === "SERVER_MOVED" && typeof details.result === "string" && Object.hasOwn(MOVE_RESULTS, details.result)
      ? MOVE_RESULTS[details.result]
      : action;
  // A runner's update that failed, or one done by hand on the node.
  if (action === "NODE_UPDATED") {
    if (details.result === "failed") key = "NODE_UPDATED_FAILED";
    else if (details.byHand === true) key = "NODE_UPDATED_BY_HAND";
    if (!vars.from) vars.from = "?";
  }
  if (action === "ROUTER_RESTARTED" && details.result === "failed") key = "ROUTER_RESTARTED_FAILED";
  // One backup, said as one.
  if ((action === "SERVER_MOVE_BACKUPS_BACK" || action === "SERVER_MOVE_BACKUPS_KEPT") && details.count === 1) {
    key = `${action}_ONE`;
  }
  // A confirmation that left what an admin stopped waiting for says so, and no size.
  if (action === "SERVER_MOVE_SOURCE_DELETED" && vars.stayed) key = "SERVER_MOVE_SOURCE_DELETED_STAYED";
  // A server switched to a name (the plain label), renamed, or switched back to its own port.
  if (action === "SERVER_ROUTING_CHANGED") {
    if (details.change === "renamed") key = "SERVER_ROUTING_CHANGED_RENAMED";
    else if (details.change === "port") key = "SERVER_ROUTING_CHANGED_PORT";
  }
  return t(`activity.actions.${key}`, vars);
}
