"use client";

import { useState, useEffect } from "react";
import { toast } from "sonner";
import {
  Loader2,
  RotateCcw,
  Globe,
  FileText,
  Package,
  Puzzle,
  Database,
  AlertCircle,
  FileArchive,
  Info,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import { FollowError, followEndTexts, restoreAndFollow, type FollowedJob } from "@/components/backups/follow-job";
import { backupReason } from "@/components/backups/backup-reason";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";

type ComponentId = "world" | "config" | "mods" | "plugins" | "datapacks";

interface BackupAnalysis {
  components: Record<string, string[]>;
  totalFiles: number;
  totalSize: number;
}

interface RestoreBackupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  backupId: string;
  backupName: string;
  serverId: string;
  serverName: string;
  /** Pre-known components from the backup record (skip analysis) */
  availableComponents?: string[];
  onRestored?: () => void;
}

export function RestoreBackupDialog({
  open,
  onOpenChange,
  backupId,
  backupName,
  serverId,
  serverName,
  availableComponents,
  onRestored,
}: RestoreBackupDialogProps) {
  const { t } = useLocale();

  const COMPONENT_META = [
    { id: "world" as const,      label: t("backupDialogs.components.world"),      description: t("backupDialogs.components.worldDescShort"),   icon: Globe },
    { id: "config" as const,     label: t("backupDialogs.components.config"),     description: t("backupDialogs.components.configDescShort"),  icon: FileText },
    { id: "mods" as const,       label: t("backupDialogs.components.mods"),       description: t("backupDialogs.components.modsDesc"),         icon: Package },
    { id: "plugins" as const,    label: t("backupDialogs.components.plugins"),    description: t("backupDialogs.components.pluginsDescShort"), icon: Puzzle },
    { id: "datapacks" as const,  label: t("backupDialogs.components.datapacks"),  description: t("backupDialogs.components.datapacksDesc"),    icon: Database },
  ];

  const [analysis, setAnalysis] = useState<BackupAnalysis | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // The restore's job while it runs, and why it failed when it did.
  const [job, setJob] = useState<FollowedJob | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [selectedComponents, setSelectedComponents] = useState<ComponentId[]>([]);

  // Analyze backup contents when dialog opens
  useEffect(() => {
    if (!open || !backupId) return;
    setFailure(null);

    if (availableComponents && availableComponents.length > 0) {
      setSelectedComponents(availableComponents as ComponentId[]);
      setAnalysis(null);
      setAnalyzing(false);
      return;
    }

    setAnalyzing(true);
    fetch(`/api/backups/${backupId}/analyze`)
      .then((r) => {
        if (!r.ok) throw new Error();
        return r.json();
      })
      .then((data: BackupAnalysis) => {
        setAnalysis(data);
        const detected = Object.entries(data.components)
          .filter(([, files]) => files.length > 0)
          .map(([comp]) => comp as ComponentId);
        setSelectedComponents(detected);
      })
      .catch(() => toast.error(t("backupDialogs.restore.analysisFailed")))
      .finally(() => setAnalyzing(false));
  }, [open, backupId, availableComponents]);

  function toggleComponent(id: ComponentId) {
    setSelectedComponents((prev) =>
      prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id],
    );
  }

  const detectedComponents = availableComponents
    ? (availableComponents as ComponentId[])
    : analysis
      ? (Object.entries(analysis.components)
          .filter(([, files]) => files.length > 0)
          .map(([comp]) => comp) as ComponentId[])
      : [];

  function toggleAll() {
    setSelectedComponents((prev) =>
      prev.length === detectedComponents.length ? [] : [...detectedComponents],
    );
  }

  async function handleRestore() {
    if (selectedComponents.length === 0) {
      toast.error(t("backupDialogs.restore.selectMinOne"));
      return;
    }
    setRestoring(true);
    setJob(null);
    setFailure(null);
    try {
      // Queued first; restored only when its job is done.
      const ended = await restoreAndFollow(backupId, serverId, selectedComponents, setJob);
      if (ended.status === "error") {
        throw new Error(ended.error ? backupReason(ended.error, t) : t("backupDialogs.restore.failed"));
      }
      toast.success(t("backupDialogs.restore.success"));
      onOpenChange(false);
      onRestored?.();
    } catch (err) {
      const message =
        err instanceof FollowError
          ? followEndTexts(t)[err.reason]
          : err instanceof Error && err.message
            ? backupReason(err.message, t)
            : t("backupDialogs.restore.errorRestore");
      setFailure(message);
      toast.error(message);
    } finally {
      setRestoring(false);
      setJob(null);
    }
  }

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="h-5 w-5" />
            {t("backupDialogs.restore.title")}
          </DialogTitle>
          <DialogDescription>
            {t("backupDialogs.restore.desc", { backup: backupName, server: serverName })}
          </DialogDescription>
        </DialogHeader>

        {analyzing ? (
          <div className="flex items-center justify-center py-8 gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span className="text-sm">{t("backupDialogs.restore.analyzing")}</span>
          </div>
        ) : (
          <div className="space-y-1 py-2">
            <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning-muted px-3 py-2 mb-3">
              <Info className="h-4 w-4 text-warning shrink-0" />
              <p className="text-xs font-medium text-warning">
                {t("backupDialogs.restore.warning")}
              </p>
            </div>

            {detectedComponents.length > 1 && (
              <div className="flex items-center justify-between pb-2 mb-2 border-b border-border">
                <Label
                  className="text-sm font-medium cursor-pointer"
                  onClick={toggleAll}
                >
                  {t("backupDialogs.restore.selectAll")}
                </Label>
                <Checkbox
                  checked={selectedComponents.length === detectedComponents.length}
                  onCheckedChange={toggleAll}
                />
              </div>
            )}

            {COMPONENT_META.map((comp) => {
              const Icon = comp.icon;
              const isAvailable = detectedComponents.includes(comp.id);
              const checked = selectedComponents.includes(comp.id);
              const fileCount = analysis?.components[comp.id]?.length ?? 0;

              return (
                <div
                  key={comp.id}
                  className={`flex items-center gap-3 rounded-lg border p-3 transition-[border-color,background-color] duration-150 ${
                    !isAvailable
                      ? "border-border bg-muted/40 opacity-50"
                      : checked
                        ? "border-brand bg-brand-muted/30 cursor-pointer"
                        : "border-border hover:border-input cursor-pointer"
                  }`}
                  onClick={() => isAvailable && toggleComponent(comp.id)}
                >
                  <div
                    className={`rounded-md p-2 transition-colors ${
                      !isAvailable
                        ? "bg-secondary text-muted-foreground"
                        : checked
                          ? "bg-brand text-brand-foreground"
                          : "bg-secondary text-muted-foreground"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium">{comp.label}</p>
                      {!isAvailable && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                          {t("backupDialogs.restore.notInBackup")}
                        </Badge>
                      )}
                      {isAvailable && fileCount > 0 && (
                        <span className="text-[10px] text-muted-foreground">
                          {t("backupDialogs.restore.fileCount", { count: fileCount })}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{comp.description}</p>
                  </div>
                  {isAvailable && (
                    <Checkbox
                      checked={checked}
                      onCheckedChange={() => toggleComponent(comp.id)}
                      onClick={(e) => e.stopPropagation()}
                    />
                  )}
                </div>
              );
            })}

            {analysis && (
              <p className="text-xs text-muted-foreground pt-2">
                {t("backupDialogs.restore.filesSummary", { files: analysis.totalFiles, size: formatSize(analysis.totalSize) })}
              </p>
            )}
          </div>
        )}

        {restoring && job && (
          <div className="space-y-1.5" role="status">
            <div className="flex items-center justify-between text-xs">
              <span className="truncate text-muted-foreground">{job.message}</span>
              <span className="ml-2 shrink-0 font-medium tabular-nums">{Math.round(job.progress ?? 0)} %</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full rounded-full bg-brand transition-[width] duration-300"
                style={{ width: `${Math.min(100, Math.max(0, job.progress ?? 0))}%` }}
              />
            </div>
          </div>
        )}
        {!restoring && failure && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2" role="alert">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <p className="text-xs text-destructive">{failure}</p>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={restoring}>
            {t("backupDialogs.restore.cancel")}
          </Button>
          <Button
            onClick={handleRestore}
            disabled={restoring || analyzing || selectedComponents.length === 0}
          >
            {restoring ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                {t("backupDialogs.restore.restoring")}
              </>
            ) : (
              <>
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                {selectedComponents.length === detectedComponents.length
                  ? t("backupDialogs.restore.restoreAll")
                  : t("backupDialogs.restore.restoreN", { count: selectedComponents.length })}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
