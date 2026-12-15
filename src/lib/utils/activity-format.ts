import { interpolate, type TFunction } from "@/lib/i18n/index";
import { formatBytes } from "@/lib/formatters";
import { visibleText } from "./visible-text";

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

/**
 * A CloudNet node's changes, each logged twice: `result: "requested"` before
 * the order is given, then the outcome: done (no result), "refused" before
 * the node acted, or "unknown" when the node did not say whether it was done.
 */
const CLOUDNET_CHANGES = new Set(["NODE_PORT_OPENED", "NODE_PORT_CLOSED", "CLOUDNET_RESTARTED"]);
const CHANGE_RESULTS: Record<string, string> = { requested: "REQUESTED", refused: "REFUSED", unknown: "UNKNOWN" };

/** A change to a network's record, marked `result: "unknown"` when its write failed and may have been made or not. */
const NETWORK_CHANGES = new Set([
  "NETWORK_CREATED",
  "NETWORK_UPDATED",
  "NETWORK_MEMBER_ADDED",
  "NETWORK_MEMBER_ROLE_CHANGED",
  "NETWORK_MEMBER_REMOVED",
  "NETWORK_ROUTE_CHANGED",
]);

/** A node console command that got a hint, or was refused, instead of being sent: its own label. */
const CONSOLE_OUTCOMES: Record<string, string> = { hint: "NETWORK_CONSOLE_COMMAND_HINT", refused: "NETWORK_CONSOLE_COMMAND_REFUSED" };

/** NODE_ENROLL_REFUSED's `reason`, for a runner that said it is on the panel's own machine: its own label. */
const LOCAL_REFUSALS: Record<string, string> = {
  "local-proof": "NODE_ENROLL_REFUSED_LOCAL_PROOF",
  "local-taken": "NODE_ENROLL_REFUSED_LOCAL_TAKEN",
  "local-ports": "NODE_ENROLL_REFUSED_LOCAL_PORTS",
};

/** SERVER_RESTART_DROPPED's `reason`: the label that says why. */
const DROP_REASONS: Record<string, string> = { maintenance: "MAINTENANCE", panelStopped: "PANEL_STOPPED" };

/** A host as logged: a node's name, or "local" for the panel's own machine. */
function hostOf(t: TFunction, value: unknown): string {
  return value == null || value === "" || value === "local" ? t("servers.hosts.local") : String(value);
}

/** A piece of a label: the panel's words (with the names in them), or a console command somebody typed. */
export type ActivityLabelPart = { text: string } | { command: string };

/**
 * A localized activity-log label as one text (see activityLabelParts). Where
 * it is shown to somebody, ActivityLabel keeps a command apart from the
 * words around it; this is for a place that takes text only.
 */
export function formatActivityLabel(
  t: TFunction,
  action: string,
  actorUsername: string,
  details: Record<string, unknown>,
): string {
  return activityLabelParts(t, action, actorUsername, details)
    .map((part) => ("command" in part ? part.command : part.text))
    .join("");
}

/**
 * Render a localized activity-log label. Maps a log entry's `details` map onto
 * the `{interpolation}` placeholders used by the `activity.actions.*` strings.
 * A console command is a part of its own, with what cannot be seen in it
 * written out (visibleText): only where the label's own text names it.
 */
export function activityLabelParts(
  t: TFunction,
  action: string,
  actorUsername: string,
  details: Record<string, unknown>,
): ActivityLabelPart[] {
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
    // A CloudNet network, and a port on a CloudNet node.
    network: String(details.networkName ?? ""),
    port: String(details.port ?? ""),
    proto: String(details.proto ?? ""),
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
  // A planned restart dropped: its time passed in maintenance, or while the panel was not running.
  if (action === "SERVER_RESTART_DROPPED" && typeof details.reason === "string" && Object.hasOwn(DROP_REASONS, details.reason)) {
    key = `SERVER_RESTART_DROPPED_${DROP_REASONS[details.reason]}`;
  }
  // A port change or a CloudNet restart asked for, refused, or whose outcome the node did not say.
  if (CLOUDNET_CHANGES.has(action) && typeof details.result === "string" && Object.hasOwn(CHANGE_RESULTS, details.result)) {
    key = `${action}_${CHANGE_RESULTS[details.result]}`;
  }
  if (
    action === "NETWORK_CONSOLE_COMMAND" &&
    typeof details.outcome === "string" &&
    Object.hasOwn(CONSOLE_OUTCOMES, details.outcome)
  ) {
    key = CONSOLE_OUTCOMES[details.outcome];
  }
  if (action === "NETWORK_CONSOLE_COMMAND") {
    // In full as it was typed: text, never markup.
    const command = visibleText(String(details.command ?? ""));
    return t(`activity.actions.${key}`)
      .split("{command}")
      .flatMap((text, i) => [...(i > 0 ? [{ command }] : []), ...(text ? [{ text: interpolate(text, vars) }] : [])]);
  }
  // A CloudNet node on the panel's own machine, and why a runner that said it is there was refused.
  if (action === "NODE_ADDED" && details.local === true) key = "NODE_ADDED_LOCAL";
  if (
    action === "NODE_ENROLL_REFUSED" &&
    typeof details.reason === "string" &&
    Object.hasOwn(LOCAL_REFUSALS, details.reason)
  ) {
    key = LOCAL_REFUSALS[details.reason];
  }
  // A network's hostname on the panel's router, set or changed (the plain label), or taken away.
  if (action === "NETWORK_ROUTE_CHANGED" && details.to == null) key = "NETWORK_ROUTE_CHANGED_GONE";
  // A server switched to a name (the plain label), renamed, or switched back to its own port.
  if (action === "SERVER_ROUTING_CHANGED") {
    if (details.change === "renamed") key = "SERVER_ROUTING_CHANGED_RENAMED";
    else if (details.change === "port") key = "SERVER_ROUTING_CHANGED_PORT";
  }
  const label = t(`activity.actions.${key}`, vars);
  return [{ text: NETWORK_CHANGES.has(action) && details.result === "unknown" ? `${label} ${t("activity.outcomeUnknown")}` : label }];
}
