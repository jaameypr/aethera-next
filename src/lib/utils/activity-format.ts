import type { TFunction } from "@/lib/i18n/index";
import { formatBytes } from "@/lib/formatters";

/** Moves and "empty this host": their details name hosts, the panel's machine as "local". */
const MOVE_ACTIONS = new Set(["SERVER_MOVED", "SERVER_MOVE_SOURCE_DELETED", "HOST_EMPTIED"]);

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
  };
  // A move that failed, or went back to the state before it, says so.
  const key =
    action === "SERVER_MOVED" && (details.result === "failed" || details.result === "reverted")
      ? `SERVER_MOVED_${String(details.result).toUpperCase()}`
      : action;
  return t(`activity.actions.${key}`, vars);
}
