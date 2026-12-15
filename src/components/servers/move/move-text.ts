import { toast } from "sonner";
import type { TFunction } from "@/lib/i18n/index";
import type { MoveStateView, MoveView } from "@/lib/moves/types";
import { routingRefusalParams } from "@/components/servers/routing-errors";

/** The id the panel's own machine has among the hosts. */
export const LOCAL_HOST = "local";

/** A host by its name; the panel's own machine by the words used for it elsewhere. */
export function hostName(host: { name: string | null } | null | undefined, t: TFunction): string {
  return host?.name ?? t("servers.hosts.local");
}

/** A move that still goes on: the page asks for it again every few seconds. */
export const MOVE_BUSY: ReadonlySet<MoveStateView> = new Set(["moving", "reverting", "confirming"]);

/**
 * No new move while one goes on, or while the copy an earlier one left
 * waits for its confirmation (a failed move leaves one when it went back
 * once its folder was in place on the target).
 */
export function moveBlocksNew(move: MoveView | null): boolean {
  if (!move) return false;
  if (MOVE_BUSY.has(move.state)) return true;
  return (move.state === "moved" || move.state === "reverted" || move.state === "failed") && move.canConfirm;
}

/** The codes whose words cannot say what happened: the panel's English comes along as details. */
const WITH_DETAIL = new Set(["MOVE_FAILED", "MOVE_HOST_ERROR", "GIVE_UP_FAILED"]);

/** Why a move failed, or an item of a run was skipped, in the user's words. */
export interface Reason {
  text: string;
  /** The panel's English words, for the codes that need them. */
  detail: string | null;
}

/**
 * The reason behind a code: its words from the first of `namespaces` that
 * has them, filled with `params`. The panel's English words instead when no
 * namespace knows the code, or the words name a value `params` lack.
 */
export function reasonText(
  code: string | null,
  params: Record<string, string | number> | null,
  english: string | null,
  t: TFunction,
  namespaces: readonly string[] = ["servers.move.reasons"],
): Reason | null {
  if (code) {
    for (const namespace of namespaces) {
      const key = `${namespace}.${code}`;
      const text = t(key, params ?? {});
      if (text === key) continue;
      if (english && /\{\w+\}/.test(text)) break;
      return { text, detail: english && WITH_DETAIL.has(code) ? english : null };
    }
  }
  return english ? { text: english, detail: null } : null;
}

/** The refusals a user can act on, said in their language (the panel's text comes along). */
const KNOWN_CODES = new Set([
  "SERVER_MOVING",
  "MOVE_PENDING",
  "NODE_NOT_OPEN",
  "NOT_ON_HOST",
  "HOST_UNREACHABLE",
  "PORT_IN_USE",
  "IDENTIFIER_TAKEN",
  "NOT_ENOUGH_DISK",
  "MOVE_SAME_HOST",
  "BACKUP_RUNNING",
  "SERVER_BUSY",
  "EMPTY_RUNNING",
  "EMPTY_UNCONFIRMED",
  "ROUTED_SERVER_MOVE",
  "PORT_NEEDED",
  "ROUTE_NAME_TAKEN",
  "ROUTE_NAME_HELD",
  "ROUTE_QUOTA",
  "ROUTES_FULL",
  "ROUTING_NEEDS_UPDATE",
  "ROUTING_OFF",
  "ROUTE_NAME_INVALID",
  "AUTOPAUSE_HARDENED",
  "EMPTY_ITEM_MOVING",
  "EMPTY_NO_PORT_ITEM",
  "SERVER_DELETED",
  "NO_PORT_NEEDED",
  "NO_TARGET_BACKUPS",
]);

export interface ApiError {
  error?: string;
  code?: string;
  /** ROUTE_QUOTA: the most names one project may have on the host. */
  limit?: number;
  /** ROUTE_NAME_HELD: until when the name is held for another project (ISO time). */
  until?: string;
}

/** What a refused request said, or nothing readable. */
export async function readError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as ApiError;
  return body && typeof body === "object" ? body : {};
}

/** Shows a refusal the way the other pages do: a toast with the panel's message. */
export function toastError(body: ApiError, t: TFunction, fallbackKey: string): void {
  if (body.code && KNOWN_CODES.has(body.code)) {
    toast.error(
      t(`servers.move.errors.${body.code}`, routingRefusalParams(body)),
      body.error ? { description: body.error } : undefined,
    );
    return;
  }
  toast.error(body.error ?? t(fallbackKey));
}

/** "1 backup" / "3 backups". */
export function backupCount(count: number, t: TFunction): string {
  return count === 1 ? t("servers.move.backupsOne") : t("servers.move.backupsMany", { count });
}
