import { RESTORE_NO_ROOM_COW_TEXT, RESTORE_NO_ROOM_TEXT } from "@/host/rules/restore-room";
import type { TFunction } from "@/lib/i18n";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";
import { BACKUP_MOVED, BACKUP_NOT_COMPLETED } from "@/lib/utils/backup-status";
import { SHARE_RUNNING } from "@/lib/utils/backup-share";

/**
 * A reason the panel gave about a backup (a job's error, a refusal), in the
 * user's language where the pages know it; any other as the panel said it.
 */
export function backupReason(reason: string, t: TFunction): string {
  if (reason === ARCHIVE_CHANGED) return t("servers.backups.archiveChanged");
  if (reason === BACKUP_NOT_COMPLETED) return t("servers.backups.notCompleted");
  if (reason === BACKUP_MOVED) return t("servers.backups.backupMoved");
  if (reason === SHARE_RUNNING) return t("servers.backups.shareRunning");
  if (reason === RESTORE_NO_ROOM_TEXT) return t("servers.backups.restoreNoRoom");
  if (reason === RESTORE_NO_ROOM_COW_TEXT) return t("servers.backups.restoreNoRoomCow");
  return reason;
}
