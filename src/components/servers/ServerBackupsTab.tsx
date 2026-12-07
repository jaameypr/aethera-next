"use client";

import { useState, useEffect, useTransition, useRef, useCallback } from "react";
import { useLocale } from "@/context/locale-context";
import { toast } from "sonner";
import {
  Plus,
  Trash2,
  RotateCcw,
  HardDrive,
  Share2,
  RefreshCw,
  ExternalLink,
  Copy,
  Loader2,
  CheckCircle2,
  XCircle,
  Clock,
  ChevronDown,
  Settings2,
  Globe,
  FileText,
  Package,
  Puzzle,
  Database,
  Upload,
  Download,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/utils";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ImportBackupDialog } from "@/components/backups/import-backup-dialog";
import { RestoreBackupDialog } from "@/components/backups/restore-backup-dialog";
import { backupReason } from "@/components/backups/backup-reason";
import {
  BackupHostLabel,
  BackupNodeNote,
  downloadBackup,
  nodeHolds,
  type BackupNode,
} from "@/components/backups/backup-host";

interface Backup {
  _id: string;
  name: string;
  filename: string;
  size: number;
  components: string[];
  status?: string;
  strategy?: string;
  shareUrl?: string;
  errorMessage?: string;
  createdAt: string;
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

/** Locale-aware relative time ("2 hours ago"). No new i18n keys needed. */
function formatRelative(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diffMs = then - Date.now();
  const abs = Math.abs(diffMs);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000000],
    ["month", 2592000000],
    ["day", 86400000],
    ["hour", 3600000],
    ["minute", 60000],
  ];
  for (const [unit, ms] of units) {
    if (abs >= ms) return rtf.format(Math.round(diffMs / ms), unit);
  }
  return rtf.format(Math.round(diffMs / 1000), "second");
}

function StatusBadge({ status }: { status?: string }) {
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
        <Badge variant="outline" className="gap-1.5 border-info/40 text-info">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-info opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-info" />
          </span>
          {t("servers.backups.statusInProgress")}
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
          <CheckCircle2 className="h-3 w-3" /> {t("servers.backups.statusDone")}
        </Badge>
      );
  }
}

type BackupComponentId = "world" | "config" | "mods" | "plugins" | "datapacks";

const ALL_COMPONENT_IDS: BackupComponentId[] = ["world", "config", "mods", "plugins", "datapacks"];

export function ServerBackupsTab({
  serverId,
  serverName,
  node = null,
  hostReachable = true,
}: {
  serverId: string;
  serverName: string;
  /** The node the server is on; none for this machine. */
  node?: { name: string } | null;
  /** Whether the server's node can be reached now. */
  hostReachable?: boolean;
}) {
  const { t } = useLocale();
  // Nothing is made or restored into the server while its node is away.
  const hostAway = !!node && !hostReachable;

  const BACKUP_COMPONENTS: {
    id: BackupComponentId;
    label: string;
    description: string;
    icon: React.ElementType;
  }[] = [
    { id: "world",      label: t("backupDialogs.components.world"),      description: t("backupDialogs.components.worldDesc"),      icon: Globe },
    { id: "config",     label: t("backupDialogs.components.config"),     description: t("backupDialogs.components.configDesc"),     icon: FileText },
    { id: "mods",       label: t("backupDialogs.components.mods"),       description: t("backupDialogs.components.modsDesc"),       icon: Package },
    { id: "plugins",    label: t("backupDialogs.components.plugins"),    description: t("backupDialogs.components.pluginsDesc"),    icon: Puzzle },
    { id: "datapacks",  label: t("backupDialogs.components.datapacks"),  description: t("backupDialogs.components.datapacksDesc"),  icon: Database },
  ];

  const [backups, setBackups] = useState<Backup[]>([]);
  const [loading, setLoading] = useState(true);
  const [capabilities, setCapabilities] = useState<BackupCapabilities | null>(null);
  const [isPending, startTransition] = useTransition();
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [customDialogOpen, setCustomDialogOpen] = useState(false);
  const [selectedComponents, setSelectedComponents] = useState<BackupComponentId[]>([...ALL_COMPONENT_IDS]);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<Backup | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchBackups = useCallback(async () => {
    try {
      const res = await fetch(`/api/servers/${serverId}/backups`);
      if (!res.ok) throw new Error();
      setBackups(await res.json());
    } catch {
      toast.error(t("servers.backups.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [serverId, t]);

  useEffect(() => {
    fetchBackups();
    fetch("/api/backups/capabilities")
      .then((r) => r.ok ? r.json() : null)
      .then((c) => c && setCapabilities(c))
      .catch(() => {});
  }, [fetchBackups]);

  // Poll while any backup is pending/in_progress
  useEffect(() => {
    const hasPending = backups.some(
      (b) => b.status === "pending" || b.status === "in_progress",
    );

    if (hasPending && !pollRef.current) {
      pollRef.current = setInterval(fetchBackups, 5000);
    } else if (!hasPending && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }

    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [backups, fetchBackups]);

  function handleCreate(components: BackupComponentId[] = [...ALL_COMPONENT_IDS]) {
    startTransition(async () => {
      try {
        const res = await fetch(`/api/servers/${serverId}/backups`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ components }),
        });
        if (!res.ok) throw new Error((await res.json()).error);
        const data = await res.json();
        if (data.strategy === "async") {
          toast.success(t("servers.backups.started"));
        } else {
          toast.success(t("servers.backups.created"));
        }
        fetchBackups();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("servers.backups.createFailed"));
      }
    });
  }

  function handleCustomBackup() {
    if (selectedComponents.length === 0) {
      toast.error(t("servers.backups.selectMinOne"));
      return;
    }
    setCustomDialogOpen(false);
    handleCreate(selectedComponents);
  }

  function toggleComponent(id: BackupComponentId) {
    setSelectedComponents((prev) =>
      prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id],
    );
  }

  function toggleAll() {
    setSelectedComponents((prev) =>
      prev.length === ALL_COMPONENT_IDS.length ? [] : [...ALL_COMPONENT_IDS],
    );
  }

  function handleRestore(backup: Backup) {
    setRestoreTarget(backup);
  }

  function handleDelete(backupId: string) {
    startTransition(async () => {
      try {
        const res = await fetch(
          `/api/servers/${serverId}/backups/${backupId}`,
          { method: "DELETE" },
        );
        const body = (await res.json().catch(() => null)) as {
          error?: string;
          fileLeftInPlace?: boolean;
          where?: string;
        } | null;
        if (!res.ok) throw new Error(body?.error || t("servers.backups.deleteFailed"));
        if (body?.fileLeftInPlace) {
          toast.warning(
            body.where === "removed-node"
              ? t("servers.backups.deletedFileOnRemovedNode")
              : t("servers.backups.deletedFileOutside"),
          );
        } else {
          toast.success(t("servers.backups.deleted"));
        }
        fetchBackups();
      } catch (err) {
        toast.error(err instanceof Error && err.message ? err.message : t("servers.backups.deleteFailed"));
      }
    });
  }

  async function handleShare(backupId: string, force = false) {
    setSharingId(backupId);
    try {
      const url = force
        ? `/api/backups/${backupId}/share?force=true`
        : `/api/backups/${backupId}/share`;
      const res = await fetch(url, { method: "POST" });
      if (!res.ok) throw new Error(backupReason((await res.json()).error ?? "", t));
      const data = await res.json();
      toast.success(force ? t("servers.backups.reshared") : t("servers.backups.shareCreated"));
      fetchBackups();
      if (data.shareUrl) {
        await copyToClipboard(data.shareUrl);
        toast.info(t("servers.backups.linkCopied"));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.backups.shareFailed"));
    } finally {
      setSharingId(null);
    }
  }

  function copyShareUrl(url: string) {
    copyToClipboard(url);
    toast.info(t("servers.backups.linkCopiedShort"));
  }

  const isCompleted = (b: Backup) => !b.status || b.status === "completed";
  // Where each backup lies is said once one of them is on a node.
  const showHosts = !!node || backups.some((b) => !!b.node);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <p className="text-sm text-muted-foreground">{t("servers.backups.count", { count: backups.length })}</p>
          {/* The async-backups module makes backups only of servers on this machine. */}
          {capabilities?.async && !node && (
            <Badge variant="secondary" className="text-xs">{t("servers.backups.asyncBadge")}</Badge>
          )}
          {capabilities?.sharing && (
            <Badge variant="secondary" className="text-xs">{t("servers.backups.sharingBadge")}</Badge>
          )}
        </div>
        <div className="flex items-center">
          <Button
            onClick={() => handleCreate()}
            disabled={isPending || hostAway}
            title={hostAway ? t("servers.hosts.noAction") : undefined}
            size="sm"
            className="rounded-r-none"
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            {isPending ? t("servers.backups.creating") : t("servers.backups.create")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                disabled={isPending || hostAway}
                className="rounded-l-none border-l border-l-primary-foreground/20 px-2"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => {
                  setSelectedComponents([...ALL_COMPONENT_IDS]);
                  setCustomDialogOpen(true);
                }}
              >
                <Settings2 className="mr-2 h-4 w-4" />
                {t("servers.backups.customBackup")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setImportDialogOpen(true)}>
                <Upload className="mr-2 h-4 w-4" />
                {t("servers.backups.importBackup")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {loading ? (
        <div className="space-y-2">
          <span className="sr-only">{t("servers.backups.loading")}</span>
          {Array.from({ length: 3 }).map((_, i) => (
            <Card key={i}>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 py-3">
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton className="h-4 w-1/3" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
                <Skeleton className="ml-2 h-8 w-8 rounded-md" />
              </CardHeader>
            </Card>
          ))}
        </div>
      ) : backups.length === 0 ? (
        <EmptyState
          icon={<HardDrive className="h-6 w-6" />}
          title={t("servers.backups.empty")}
        />
      ) : (
        <div className="space-y-2">
          {backups.map((backup) => {
          const isRunning = backup.status === "pending" || backup.status === "in_progress";
          // The archive cannot be reached while its node is away: listed, not used.
          const held = nodeHolds(backup.node);
          return (
            <Card key={backup._id} className="animate-fade-in" data-testid="backup-row">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <CardTitle className="truncate text-sm">
                      {backup.filename}
                    </CardTitle>
                    <StatusBadge status={backup.status} />
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {showHosts && (
                      <>
                        <BackupHostLabel node={backup.node} />
                        {" · "}
                      </>
                    )}
                    {backup.size > 0 && `${formatSize(backup.size)} · `}
                    <span title={new Date(backup.createdAt).toLocaleString()}>
                      {formatRelative(backup.createdAt)}
                    </span>{" "}
                    · {backup.components.join(", ")}
                    {backup.strategy === "async" && ` · ${t("servers.backups.asyncLabel")}`}
                  </p>
                  {/* Indeterminate progress bar while the backup is running */}
                  {isRunning && (
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-info-muted">
                      <div className="h-full w-1/3 animate-shimmer rounded-full bg-gradient-to-r from-info/40 via-info to-info/40 bg-[length:200%_100%]" />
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
                        className="text-xs text-info hover:underline truncate max-w-[200px]"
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
                  {isCompleted(backup) && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={held}
                      onClick={() => downloadBackup(backup._id, backup.filename, t("servers.backups.downloadFailed"))}
                      title={t("servers.backups.downloadTitle")}
                    >
                      <Download className="h-4 w-4" />
                    </Button>
                  )}
                  {capabilities?.sharing && isCompleted(backup) && !backup.shareUrl && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={held || sharingId === backup._id}
                      onClick={() => handleShare(backup._id)}
                      title={t("servers.backups.shareTitle")}
                    >
                      {sharingId === backup._id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Share2 className="h-4 w-4" />
                      )}
                    </Button>
                  )}
                  {capabilities?.sharing && isCompleted(backup) && backup.shareUrl && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={held || sharingId === backup._id}
                      onClick={() => handleShare(backup._id, true)}
                      title={t("servers.backups.reshareTitle")}
                    >
                      {sharingId === backup._id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <RefreshCw className="h-4 w-4" />
                      )}
                    </Button>
                  )}
                  {isCompleted(backup) && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={isPending || held || hostAway}
                      onClick={() => handleRestore(backup)}
                      title={t("servers.backups.restoreTitle")}
                      className="text-warning hover:bg-warning-muted hover:text-warning"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    // A removed node's backup: only its entry can go.
                    disabled={isPending || (held && !backup.node?.removed)}
                    onClick={() => handleDelete(backup._id)}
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

      {/* Custom Backup Dialog */}
      <Dialog open={customDialogOpen} onOpenChange={setCustomDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("servers.backups.customDialogTitle")}</DialogTitle>
            <DialogDescription>
              {t("servers.backups.customDialogDesc")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1 py-2">
            <div className="flex items-center justify-between pb-2 mb-2 border-b border-border">
              <Label className="text-sm font-medium cursor-pointer" onClick={toggleAll}>
                {t("servers.backups.selectAll")}
              </Label>
              <Checkbox
                checked={selectedComponents.length === ALL_COMPONENT_IDS.length}
                onCheckedChange={toggleAll}
              />
            </div>

            {BACKUP_COMPONENTS.map((comp) => {
              const Icon = comp.icon;
              const checked = selectedComponents.includes(comp.id);
              return (
                <div
                  key={comp.id}
                  className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${
                    checked
                      ? "border-brand bg-brand-muted"
                      : "border-border hover:border-input"
                  }`}
                  onClick={() => toggleComponent(comp.id)}
                >
                  <div className={`rounded-md p-2 ${
                    checked
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                  }`}>
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">{comp.label}</p>
                    <p className="text-xs text-muted-foreground">{comp.description}</p>
                  </div>
                  <Checkbox
                    checked={checked}
                    onCheckedChange={() => toggleComponent(comp.id)}
                    onClick={(e) => e.stopPropagation()}
                  />
                </div>
              );
            })}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setCustomDialogOpen(false)}>
              {t("servers.backups.cancel")}
            </Button>
            <Button
              onClick={handleCustomBackup}
              disabled={selectedComponents.length === 0 || isPending}
            >
              {isPending ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  {t("servers.backups.creating")}
                </>
              ) : (
                <>
                  <Plus className="mr-1.5 h-3.5 w-3.5" />
                  {selectedComponents.length === ALL_COMPONENT_IDS.length
                    ? t("servers.backups.fullBackup")
                    : t("servers.backups.backupNComponents", { count: selectedComponents.length })}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import Backup Dialog */}
      <ImportBackupDialog
        open={importDialogOpen}
        onOpenChange={setImportDialogOpen}
        onImported={() => fetchBackups()}
      />

      {/* Restore Backup Dialog */}
      {restoreTarget && (
        <RestoreBackupDialog
          open={!!restoreTarget}
          onOpenChange={(open) => !open && setRestoreTarget(null)}
          backupId={restoreTarget._id}
          backupName={restoreTarget.filename}
          serverId={serverId}
          serverName={serverName}
          availableComponents={restoreTarget.components}
          onRestored={() => fetchBackups()}
        />
      )}
    </div>
  );
}
