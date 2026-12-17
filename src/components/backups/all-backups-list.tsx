"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  Share2,
  RefreshCw,
  ExternalLink,
  Copy,
  Loader2,
  CheckCircle2,
  XCircle,
  Clock,
  HardDrive,
  Server,
  Upload,
  Download,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/utils";
import {
  Card,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { ImportBackupDialog } from "@/components/backups/import-backup-dialog";
import { backupReason } from "@/components/backups/backup-reason";
import { deleteBackupAt } from "@/components/backups/delete-backup";
import { useLocale } from "@/context/locale-context";
import {
  BackupHostLabel,
  BackupNodeNote,
  downloadBackup,
  nodeHolds,
  type BackupNode,
} from "@/components/backups/backup-host";

interface Backup {
  _id: string;
  serverId: string;
  serverName: string;
  /** Its server was deleted: this can be the last copy of its world. */
  serverDeleted?: boolean;
  name: string;
  filename: string;
  size: number;
  components: string[];
  status: string;
  strategy: string;
  shareUrl?: string;
  errorMessage?: string;
  createdAt: string;
  createdBy: string | null;
  /** The node the backup is on; none for this machine. */
  node?: BackupNode | null;
}

interface BackupCapabilities {
  async: boolean;
  sharing: boolean;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function StatusBadge({ status }: { status: string }) {
  const { t } = useLocale();
  switch (status) {
    case "pending":
      return (
        <Badge variant="outline" className="gap-1 border-warning/40 text-warning">
          <Clock className="h-3 w-3" /> {t("servers.backups.statusPending")}
        </Badge>
      );
    case "in_progress":
      return (
        <Badge variant="outline" className="gap-1 border-info/40 text-info">
          <Loader2 className="h-3 w-3 animate-spin" /> {t("servers.backups.statusInProgress")}
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="outline" className="gap-1 border-destructive/40 text-destructive">
          <XCircle className="h-3 w-3" /> {t("servers.backups.statusFailed")}
        </Badge>
      );
    default:
      return (
        <Badge variant="outline" className="gap-1 border-brand/40 text-brand">
          <CheckCircle2 className="h-3 w-3" /> {t("servers.backups.statusCompleted")}
        </Badge>
      );
  }
}

export function AllBackupsList({ backups: initial, currentUserId }: { backups: Backup[]; currentUserId: string }) {
  const { t } = useLocale();
  const router = useRouter();
  const [backups, setBackups] = useState(initial);
  const [deleteTarget, setDeleteTarget] = useState<Backup | null>(null);
  // Apart from the target: the question keeps its text while it fades out.
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [capabilities, setCapabilities] = useState<BackupCapabilities | null>(null);
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);

  useEffect(() => {
    fetch("/api/backups/capabilities")
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => c && setCapabilities(c))
      .catch(() => {});
  }, []);

  async function handleShare(backupId: string, force = false) {
    setSharingId(backupId);
    try {
      const url = force
        ? `/api/backups/${backupId}/share?force=true`
        : `/api/backups/${backupId}/share`;
      const res = await fetch(url, { method: "POST" });
      if (!res.ok) throw new Error(backupReason((await res.json()).error ?? "", t));
      const data = await res.json();

      setBackups((prev) =>
        prev.map((b) =>
          b._id === backupId ? { ...b, shareUrl: data.shareUrl } : b,
        ),
      );

      toast.success(force ? t("servers.backups.reshared") : t("servers.backups.shareLinkCreated"));
      if (data.shareUrl) {
        await copyToClipboard(data.shareUrl);
        toast.info(t("servers.backups.linkCopied"));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.backups.shareError"));
    } finally {
      setSharingId(null);
    }
  }

  async function handleDelete(backup: Backup) {
    setDeleting(true);
    const gone = await deleteBackupAt(`/api/backups/${backup._id}`, t);
    setDeleting(false);
    setDeleteOpen(false);
    if (!gone) return;
    setBackups((prev) => prev.filter((b) => b._id !== backup._id));
    // The page counts the backups above the list.
    router.refresh();
  }

  function copyShareUrl(url: string) {
    copyToClipboard(url);
    toast.info(t("servers.backups.linkCopied2"));
  }

  // Where each backup lies is said once one of them is on a node.
  const showHosts = backups.some((b) => !!b.node);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {capabilities?.async && (
            <Badge variant="secondary" className="text-xs">{t("servers.backups.asyncBadge")}</Badge>
          )}
          {capabilities?.sharing && (
            <Badge variant="secondary" className="text-xs">{t("servers.backups.sharingBadge")}</Badge>
          )}
        </div>
        <Button size="sm" variant="outline" onClick={() => setImportDialogOpen(true)}>
          <Upload className="mr-1.5 h-3.5 w-3.5" />
          {t("backupsShared.import.title")}
        </Button>
      </div>

      {backups.length === 0 ? (
        <EmptyState
          icon={<HardDrive className="h-6 w-6" />}
          title={t("verzeichnis.backups.noBackupsTitle")}
          description={t("verzeichnis.backups.noBackupsDesc")}
        />
      ) : (
      <div className="space-y-2">
        {backups.map((backup) => {
          // The archive cannot be reached while its node is away: listed, not used.
          const held = nodeHolds(backup.node);
          return (
          <Card
            key={backup._id}
            interactive
            className="animate-fade-in overflow-hidden"
            data-testid="backup-row"
          >
            <CardHeader className="flex flex-row items-center justify-between space-y-0 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <CardTitle className="truncate text-sm">
                    {backup.filename}
                  </CardTitle>
                  <StatusBadge status={backup.status} />
                  {backup.strategy === "async" && (
                    <Badge variant="secondary" className="text-xs">{t("servers.backups.asyncLabel")}</Badge>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-0.5">
                  <Server className="h-3 w-3" />
                  <span>{backup.serverName}</span>
                  <span>·</span>
                  {showHosts && (
                    <>
                      <BackupHostLabel node={backup.node} />
                      <span>·</span>
                    </>
                  )}
                  {backup.size > 0 && (
                    <>
                      <span>{formatSize(backup.size)}</span>
                      <span>·</span>
                    </>
                  )}
                  <span>{new Date(backup.createdAt).toLocaleString()}</span>
                  <span>·</span>
                  <span>{backup.components.join(", ")}</span>
                </div>
                {backup.status === "in_progress" && (
                  <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-info-muted">
                    <div className="h-full w-1/3 animate-shimmer rounded-full bg-gradient-to-r from-info/30 via-info to-info/30 bg-[length:200%_100%]" />
                  </div>
                )}
                <BackupNodeNote node={backup.node} />
                {backup.errorMessage && (
                  <p className="text-xs text-destructive mt-0.5">{backup.errorMessage}</p>
                )}
                {backup.shareUrl && (
                  <div className="flex items-center gap-1 mt-1">
                    <ExternalLink className="h-3 w-3 text-muted-foreground" />
                    <a
                      href={backup.shareUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-info hover:underline truncate max-w-[300px]"
                    >
                      {backup.shareUrl}
                    </a>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-5 w-5"
                      onClick={() => copyShareUrl(backup.shareUrl!)}
                    >
                      <Copy className="h-3 w-3" />
                    </Button>
                  </div>
                )}
              </div>
              <div className="flex gap-1 ml-2">
                {backup.status === "completed" && (
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={held}
                    onClick={() => downloadBackup(backup._id, backup.filename, t)}
                    title={t("servers.backups.downloadTitle")}
                  >
                    <Download className="h-4 w-4" />
                  </Button>
                )}
                {capabilities?.sharing &&
                  backup.status === "completed" &&
                  backup.createdBy === currentUserId &&
                  !backup.shareUrl && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={held || sharingId === backup._id}
                      onClick={() => handleShare(backup._id)}
                      title={t("servers.backups.shareTooltip")}
                    >
                      {sharingId === backup._id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Share2 className="h-4 w-4" />
                      )}
                    </Button>
                  )}
                {capabilities?.sharing &&
                  backup.status === "completed" &&
                  backup.createdBy === currentUserId &&
                  backup.shareUrl && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={held || sharingId === backup._id}
                      onClick={() => handleShare(backup._id, true)}
                      title={t("servers.backups.reshareTooltip")}
                    >
                      {sharingId === backup._id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <RefreshCw className="h-4 w-4" />
                      )}
                    </Button>
                  )}
                <Button
                  variant="ghost"
                  size="icon"
                  // A removed node's backup: only its entry can go.
                  disabled={deleting || (held && !backup.node?.removed)}
                  onClick={() => {
                    setDeleteTarget(backup);
                    setDeleteOpen(true);
                  }}
                  title={t("servers.backups.deleteTitle")}
                >
                  <Trash2 className="h-4 w-4 text-muted-foreground transition-colors hover:text-destructive" />
                </Button>
              </div>
            </CardHeader>
          </Card>
          );
        })}
      </div>
      )}

      <Dialog open={deleteOpen} onOpenChange={(open) => !open && !deleting && setDeleteOpen(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("verzeichnis.backups.deleteQuestion")}</DialogTitle>
            <DialogDescription className="break-words">
              {deleteTarget?.node?.removed
                ? t("verzeichnis.backups.deleteRecord")
                : t("verzeichnis.backups.deleteText", { file: deleteTarget?.filename ?? "" })}
            </DialogDescription>
          </DialogHeader>
          {deleteTarget?.serverDeleted && !deleteTarget.node?.removed && (
            <p className="text-sm text-warning">{t("verzeichnis.backups.deleteLastCopy")}</p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setDeleteOpen(false)}>
              {t("servers.backups.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => deleteTarget && handleDelete(deleteTarget)}
            >
              {t("servers.backups.deleteTitle")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ImportBackupDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        onImported={(backup) => {
          setBackups((prev) => [
            {
              _id: backup._id,
              serverId: "000000000000000000000000",
              serverName: "Import",
              name: backup.filename?.replace(/\.tar\.gz$/i, "") ?? backup.filename ?? "",
              filename: backup.filename,
              size: backup.size,
              components: backup.components,
              status: "completed",
              strategy: "import",
              createdAt: new Date().toISOString(),
              createdBy: currentUserId,
            },
            ...prev,
          ]);
        }}
      />
    </div>
  );
}
