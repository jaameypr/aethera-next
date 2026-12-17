"use client";

import { toast } from "sonner";
import type { TFunction } from "@/lib/i18n";
import { backupReason } from "./backup-reason";

/**
 * Deletes the backup at `url` and says what became of it, its file left
 * behind included. True when the backup is gone from the panel.
 */
export async function deleteBackupAt(url: string, t: TFunction): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "DELETE" });
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      fileLeftInPlace?: boolean;
      where?: string;
    } | null;
    if (!res.ok) {
      toast.error(body?.error ? backupReason(body.error, t) : t("servers.backups.deleteFailed"));
      return false;
    }
    if (body?.fileLeftInPlace) {
      toast.warning(
        body.where === "removed-node"
          ? t("servers.backups.deletedFileOnRemovedNode")
          : t("servers.backups.deletedFileOutside"),
      );
    } else {
      toast.success(t("servers.backups.deleted"));
    }
    return true;
  } catch {
    toast.error(t("servers.backups.deleteFailed"));
    return false;
  }
}
