"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import type { BackupRow } from "@/lib/networks/network-backup-types";
import { absoluteTime } from "./backups-list";

interface AskProps {
  backup: BackupRow;
  /** The panel was asked and has not answered yet. */
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

/** A question with what comes of a yes, one sentence after the other. */
function Ask({ title, texts, button, busy, onConfirm, onClose }: Omit<AskProps, "backup"> & { title: string; texts: string[]; button: string }) {
  const { t } = useLocale();
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-words pr-8">{title}</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-2 break-words">
              {texts.map((text) => (
                <p key={text}>{text}</p>
              ))}
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {t("networkBackups.ask.cancel")}
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={onConfirm}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />}
            {button}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Asks before a backup is put back (#61), and says what that does to the
 * players: the service stops, and where CloudNet keeps some of its game mode
 * running, the whole game mode is in maintenance meanwhile.
 */
export function RestoreDialog({ mode, ...ask }: AskProps & { mode: { name: string; min: number } | null }) {
  const { t, locale } = useLocale();
  const { service: name, createdAt, saved } = ask.backup;
  return (
    <Ask
      {...ask}
      title={t("networkBackups.ask.restoreTitle", { name })}
      texts={[
        t("networkBackups.ask.restoreText", { name, when: absoluteTime(createdAt, locale) }),
        ...(saved === "unconfirmed" ? [t("networkBackups.ask.restoreUnconfirmed")] : []),
        t("networkBackups.ask.restoreStop"),
        ...(mode && mode.min > 0 ? [t("networkBackups.ask.restoreMaintenance", { mode: mode.name, min: mode.min })] : []),
        t("networkBackups.ask.restoreSafe"),
      ]}
      button={t("networkBackups.ask.restoreButton")}
    />
  );
}

export function DeleteBackupDialog(ask: AskProps) {
  const { t, locale } = useLocale();
  const { service: name, createdAt, node } = ask.backup;
  return (
    <Ask
      {...ask}
      title={t("networkBackups.ask.deleteTitle")}
      texts={[
        node.removed
          ? t("networkBackups.ask.deleteRecord")
          : t("networkBackups.ask.deleteText", { name, when: absoluteTime(createdAt, locale) }),
      ]}
      button={t("networkBackups.ask.deleteButton")}
    />
  );
}
