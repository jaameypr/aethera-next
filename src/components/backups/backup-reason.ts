import type { TFunction } from "@/lib/i18n";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";
import { BACKUP_NOT_COMPLETED } from "@/lib/utils/backup-status";

/**
 * A reason the panel gave about a backup (a job's error, a refusal), in the
 * user's language where the pages know it; any other as the panel said it.
 */
export function backupReason(reason: string, t: TFunction): string {
  if (reason === ARCHIVE_CHANGED) return t("servers.backups.archiveChanged");
  if (reason === BACKUP_NOT_COMPLETED) return t("servers.backups.notCompleted");
  return reason;
}
