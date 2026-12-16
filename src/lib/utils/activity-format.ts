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
  "SERVER_MOVE_BACKUPS_DISMISSED",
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
const CLOUDNET_CHANGES = new Set([
  "NODE_PORT_OPENED",
  "NODE_PORT_CLOSED",
  "CLOUDNET_RESTARTED",
  // One entry each, whose result is set as it becomes known.
  "NETWORK_SERVICE_STARTED",
  "NETWORK_SERVICE_STOPPED",
  "NETWORK_SERVICE_RESTARTED",
]);
const CHANGE_RESULTS: Record<string, string> = { requested: "REQUESTED", refused: "REFUSED", unknown: "UNKNOWN" };

/** A change to a network's record, marked `result: "unknown"` when its write failed and may have been made or not. */
const NETWORK_CHANGES = new Set([
  "NETWORK_CREATED",
  "NETWORK_UPDATED",
  "NETWORK_MEMBER_ADDED",
  "NETWORK_MEMBER_ROLE_CHANGED",
  "NETWORK_MEMBER_REMOVED",
  "NETWORK_ROUTE_CHANGED",
  "NETWORK_CLOUDNET_UPDATED",
  "NETWORK_DELETED",
]);

/** An update of a network's CloudNet that began or failed (`result`), or was done on its node: its own label. */
const CLOUDNET_UPDATE_RESULTS: Record<string, string> = { started: "STARTED", failed: "FAILED" };

/**
 * A change of a network's cluster (#63), logged twice: when it was asked for,
 * and with what came of it minutes later (no result: it is done). A removal
 * that waits may have another between them: somebody ended the wait ("now").
 */
const CLUSTER_CHANGES = new Set([
  "NETWORK_NODE_CONNECTED",
  "NETWORK_CLUSTER_APPLIED",
  "NETWORK_NODE_REMOVED",
  "NETWORK_NODE_STANDALONE",
  "NETWORK_NODE_SHUT_OUT",
]);
const CLUSTER_RESULTS: Record<string, string> = { requested: "REQUESTED", failed: "FAILED", cancelled: "CANCELLED", now: "NOW" };

/** A node console command that got a hint, or was refused, instead of being sent: its own label. */
/** A player kick or send: its `outcome` says when it was refused (CloudNet did not do it), or nobody knows whether it was done. */
const PLAYER_ACTIONS = new Set(["NETWORK_PLAYER_KICKED", "NETWORK_PLAYER_SENT"]);

const CONSOLE_OUTCOMES: Record<string, string> = { hint: "NETWORK_CONSOLE_COMMAND_HINT", refused: "NETWORK_CONSOLE_COMMAND_REFUSED" };

/** NODE_ENROLL_REFUSED's `reason`, for a runner that said it is on the panel's own machine: its own label. */
const LOCAL_REFUSALS: Record<string, string> = {
  "local-proof": "NODE_ENROLL_REFUSED_LOCAL_PROOF",
  "local-taken": "NODE_ENROLL_REFUSED_LOCAL_TAKEN",
  "local-ports": "NODE_ENROLL_REFUSED_LOCAL_PORTS",
};
/** A change to a network's template (templates.service.ts): `result: "failed"` when it failed, with part of it maybe made. */
const TEMPLATE_CHANGE = /^NETWORK_TEMPLATE_/;
/** The entries that hold a command somebody typed. */
const COMMANDS = new Set(["NETWORK_CONSOLE_COMMAND", "NETWORK_SERVICE_COMMAND"]);

/** A change to a static service's files or backups, by its node: `result` says when it failed, or nobody knows whether it was done. */
const SERVICE_DISK_CHANGE = /^NETWORK_(FILE|FOLDER|BACKUP)_/;

/** SERVER_RESTART_DROPPED's `reason`: the label that says why. */
const DROP_REASONS: Record<string, string> = { maintenance: "MAINTENANCE", panelStopped: "PANEL_STOPPED" };

/** A host as logged: a node's name, or "local" for the panel's own machine. */
function hostOf(t: TFunction, value: unknown): string {
  return value == null || value === "" || value === "local" ? t("servers.hosts.local") : String(value);
}

/** The roles of a network's members that have a name (`networks.roles`). */
const NETWORK_ROLES = new Set<unknown>(["admin", "manager", "viewer"]);

/** A role in a network by the name its pages give it; any other as it was logged. */
function roleOf(t: TFunction, action: string, role: unknown): string {
  return action.startsWith("NETWORK_MEMBER_") && NETWORK_ROLES.has(role)
    ? t(`networks.roles.${String(role)}`)
    : String(role ?? "");
}

/** Names of the panel's own nodes, one after the other. */
function namesOf(value: unknown): string {
  return Array.isArray(value) ? value.map((name) => visibleText(String(name))).join(", ") : "";
}

/** The paths an entry names, each in quotes as it may hold a comma, and how many more there were. */
function pathsOf(t: TFunction, paths: unknown, count: unknown): string {
  if (!Array.isArray(paths) || paths.length === 0) return "";
  const named = paths.map((path) => `"${visibleText(String(path))}"`).join(", ");
  const more = typeof count === "number" ? count - paths.length : 0;
  return `: ${more > 0 ? t("networkTemplates.morePaths", { paths: named, count: more }) : named}`;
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
    role: roleOf(t, action, details.role),
    from: move ? hostOf(t, details.from) : String(details.from ?? ""),
    to: move ? hostOf(t, details.to) : visibleText(String(details.to ?? "")),
    node: String(details.nodeName ?? ""),
    count: String(details.count ?? ""),
    host: hostOf(t, details.host),
    size: typeof details.bytes === "number" ? formatBytes(details.bytes, 1) : t("activity.sizeUnknown"),
    moved: String(details.moved ?? 0),
    failed: String(details.failed ?? 0),
    skipped: String(details.skipped ?? 0),
    // A CloudNet network, and a port on a CloudNet node.
    network: String(details.networkName ?? ""),
    // A player of a network (kicked, sent): their name as text.
    player: visibleText(String(details.playerName ?? "")),
    service: String(details.service ?? ""),
    port: String(details.port ?? ""),
    proto: String(details.proto ?? ""),
    // A template of a CloudNet network, and a file or folder in it.
    template: String(details.template ?? ""),
    path: visibleText(String(details.path ?? "")),
    // The zip that was unpacked into it, and the nodes it was copied to.
    zip: details.zip ? `"${visibleText(String(details.zip))}"` : t("networkTemplates.someZip"),
    nodes: namesOf(details.nodes),
    // The node of a network another one shut out (NETWORK_NODE_SHUT_OUT).
    revoked: String(details.revokedName ?? ""),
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
  // A service that CloudNet was told to end: another thing than the stop it does itself.
  if (action === "NETWORK_SERVICE_STOPPED" && details.forced === true) key = "NETWORK_SERVICE_FORCED";
  // A port change or a CloudNet restart asked for, refused, or whose outcome the node did not say.
  if (CLOUDNET_CHANGES.has(action) && typeof details.result === "string" && Object.hasOwn(CHANGE_RESULTS, details.result)) {
    key = `${key}_${CHANGE_RESULTS[details.result]}`;
  }
  if (PLAYER_ACTIONS.has(action) && details.outcome === "refused") key = `${action}_REFUSED`;
  if (action === "NETWORK_CLOUDNET_UPDATED") {
    if (details.byHand === true) key = "NETWORK_CLOUDNET_UPDATED_BY_HAND";
    else if (typeof details.result === "string" && Object.hasOwn(CLOUDNET_UPDATE_RESULTS, details.result)) {
      key = `NETWORK_CLOUDNET_UPDATED_${CLOUDNET_UPDATE_RESULTS[details.result]}`;
    }
  }
  if (CLUSTER_CHANGES.has(action) && typeof details.result === "string" && Object.hasOwn(CLUSTER_RESULTS, details.result)) {
    key = `${action}_${CLUSTER_RESULTS[details.result]}`;
  }
  if (
    action === "NETWORK_CONSOLE_COMMAND" &&
    typeof details.outcome === "string" &&
    Object.hasOwn(CONSOLE_OUTCOMES, details.outcome)
  ) {
    key = CONSOLE_OUTCOMES[details.outcome];
  }
  if (action === "NETWORK_SERVICE_COMMAND" && details.outcome === "refused") key = "NETWORK_SERVICE_COMMAND_REFUSED";
  if (COMMANDS.has(action)) {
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
  if (TEMPLATE_CHANGE.test(action)) {
    if (action === "NETWORK_TEMPLATE_FILE_DELETED" && details.folder === true) key = "NETWORK_TEMPLATE_FILE_DELETED_FOLDER";
    let label = t(`activity.actions.${key}`, vars);
    const away = namesOf(details.away);
    if (action === "NETWORK_TEMPLATE_COPIED" && away) label += `; ${t("networkTemplates.copy.notReached", { nodes: away })}`;
    if (action === "NETWORK_TEMPLATE_UNPACKED") label += pathsOf(t, details.paths, details.count);
    return [{ text: details.result === "failed" ? `${label} ${t("networkTemplates.changeFailed")}` : label }];
  }
  if (SERVICE_DISK_CHANGE.test(action)) {
    if (action === "NETWORK_BACKUP_DELETED" && details.byRule === true) key = "NETWORK_BACKUP_DELETED_BY_RULE";
    const label = t(`activity.actions.${key}`, vars);
    const outcome = ["failed", "unknown", "partly"].find((result) => result === details.result);
    return [{ text: outcome ? `${label} ${t(`activity.nodeOutcome.${outcome}`)}` : label }];
  }
  const label = t(`activity.actions.${key}`, vars);
  if (PLAYER_ACTIONS.has(action) && details.outcome === "unknown") return [{ text: `${label} ${t("activity.nodeOutcome.unknown")}` }];
  return [{ text: NETWORK_CHANGES.has(action) && details.result === "unknown" ? `${label} ${t("activity.outcomeUnknown")}` : label }];
}
