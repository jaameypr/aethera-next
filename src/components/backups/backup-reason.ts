import type { TFunction } from "@/lib/i18n";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";

/**
 * A reason the panel gave about a backup (a job's error, a refusal), in the
 * user's language where the pages know it; any other as the panel said it.
 */
export function backupReason(reason: string, t: TFunction): string {
  return reason === ARCHIVE_CHANGED ? t("servers.backups.archiveChanged") : reason;
}
