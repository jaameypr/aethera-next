import { toast } from "sonner";
import type { TFunction } from "@/lib/i18n/index";
import type { MoveStateView, MoveView } from "@/lib/moves/types";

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
 * waits for its confirmation.
 */
export function moveBlocksNew(move: MoveView | null): boolean {
  if (!move) return false;
  if (MOVE_BUSY.has(move.state)) return true;
  return (move.state === "moved" || move.state === "reverted") && move.canConfirm;
}

/** The refusals a user can act on, said in their language (the panel's text comes along). */
const KNOWN_CODES = new Set([
  "SERVER_MOVING",
  "MOVE_PENDING",
  "NODE_NOT_OPEN",
  "HOST_UNREACHABLE",
  "PORT_IN_USE",
  "IDENTIFIER_TAKEN",
  "NOT_ENOUGH_DISK",
  "MOVE_SAME_HOST",
  "BACKUP_RUNNING",
  "SERVER_BUSY",
  "EMPTY_RUNNING",
]);

export interface ApiError {
  error?: string;
  code?: string;
}

/** What a refused request said, or nothing readable. */
export async function readError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as ApiError;
  return body && typeof body === "object" ? body : {};
}

/** Shows a refusal the way the other pages do: a toast with the panel's message. */
export function toastError(body: ApiError, t: TFunction, fallbackKey: string): void {
  if (body.code && KNOWN_CODES.has(body.code)) {
    toast.error(t(`servers.move.errors.${body.code}`), body.error ? { description: body.error } : undefined);
    return;
  }
  toast.error(body.error ?? t(fallbackKey));
}

/** "1 backup" / "3 backups". */
export function backupCount(count: number, t: TFunction): string {
  return count === 1 ? t("servers.move.backupsOne") : t("servers.move.backupsMany", { count });
}
