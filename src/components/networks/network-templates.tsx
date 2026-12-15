"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Download, Layers, Loader2, Plus, RefreshCw, Trash2, X } from "lucide-react";
import type { FollowedJob } from "@/components/backups/follow-job";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import { uploadPercent, uploadTo } from "@/lib/utils/server-upload";
import { UploadError } from "@/lib/utils/upload-chunked";
import { CreateTemplateDialog, DeleteTemplateDialog } from "./template-dialogs";
import { templateErrorText, templateUploadText } from "./template-error-text";
import { codeOf, templateDownload, templateUploadPlace, templateUrl, type TemplateAt } from "./template-file-source";
import { OpenedTemplate, shortName, TemplateNameText } from "./template-files";

interface TemplateNode {
  id: string;
  name: string;
  online: boolean;
}
interface StorageView {
  name: string;
  templates: { prefix: string; name: string; usable: boolean }[];
  more: boolean;
}
interface TransferView {
  kind: "upload" | "unpack" | "download" | "pack";
  template: string;
}
interface ZipUpload {
  file: string;
  percent: number;
  /** It is all on the panel and is unpacked: it cannot be taken back any more. */
  unpacking: boolean;
}

/** How often (ms) the page asks whether the node has a large transfer; the panel answers that itself. */
const TRANSFER_EVERY_MS = 4_000;

/**
 * The Templates tab (#60): the templates of one of the network's nodes, and
 * the files of the one that is opened. CloudNet keeps them, so each node is
 * asked for its own.
 *
 * Every name here is CloudNet's or a user's and is only ever a text child.
 */
export function NetworkTemplates({ networkKey, nodes }: { networkKey: string; nodes: TemplateNode[] }) {
  const { t } = useLocale();
  const [nodeId, setNodeId] = useState(() => (nodes.find((n) => n.online) ?? nodes[0])?.id ?? "");
  const [storages, setStorages] = useState<StorageView[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [opened, setOpened] = useState<TemplateAt | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<TemplateAt | null>(null);
  /** The template whose zip was asked for, until the browser has its address. */
  const [packing, setPacking] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<TransferView | null>(null);
  const [zip, setZip] = useState<ZipUpload | null>(null);
  const zipEnd = useRef<AbortController | null>(null);
  /** Counts up to have the opened template's files read anew. */
  const [reads, setReads] = useState(0);
  // Only the newest question counts: an answer of another node, or an older one, is not shown.
  const asked = useRef(0);
  const nodeShown = useRef(nodeId);

  const load = useCallback(async () => {
    if (!nodeId) return;
    const mine = ++asked.current;
    setLoading(true);
    const res = await fetch(`/api/networks/${networkKey}/templates?node=${nodeId}`, { cache: "no-store" }).catch(() => null);
    const body = res?.ok ? ((await res.json().catch(() => null)) as { storages: StorageView[] } | null) : null;
    const code = res && !res.ok ? await codeOf(res) : undefined;
    if (mine !== asked.current) return;
    setLoading(false);
    if (body) setStorages(body.storages);
    setProblem(body ? null : templateErrorText(code, t, t("networkTemplates.errors.load")));
  }, [networkKey, nodeId, t]);

  useEffect(() => {
    setStorages(null);
    setProblem(null);
    void load();
  }, [load]);

  const lookAtTransfer = useCallback(async () => {
    if (!nodeId || document.hidden) return;
    const res = await fetch(`/api/networks/${networkKey}/templates/transfer?node=${nodeId}`, { cache: "no-store" }).catch(() => null);
    const body = res?.ok ? ((await res.json().catch(() => null)) as { transfer: TransferView | null } | null) : null;
    // No answer says nothing about a transfer, and another node's is not this one's.
    if (body && nodeShown.current === nodeId) setTransfer(body.transfer);
  }, [networkKey, nodeId]);

  useEffect(() => {
    nodeShown.current = nodeId;
    setTransfer(null);
    void lookAtTransfer();
    const timer = setInterval(() => void lookAtTransfer(), TRANSFER_EVERY_MS);
    return () => clearInterval(timer);
  }, [lookAtTransfer, nodeId]);

  const at = (storage: string, one: { prefix: string; name: string }): TemplateAt => ({
    networkKey,
    nodeId,
    storage,
    prefix: one.prefix,
    name: one.name,
  });

  async function downloadZip(of: TemplateAt) {
    setPacking(templateUrl(of));
    try {
      const a = document.createElement("a");
      a.href = await templateDownload(of, t);
      a.download = `${of.prefix}-${of.name}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => void lookAtTransfer(), 500);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("networkTemplates.errors.generic"));
    } finally {
      setPacking(null);
    }
  }

  async function unpackZip(to: TemplateAt, file: File) {
    const end = new AbortController();
    zipEnd.current = end;
    setZip({ file: file.name, percent: 0, unpacking: false });
    const update = (change: Partial<ZipUpload>) => setZip((now) => now && { ...now, ...change });
    let result: FollowedJob["result"];
    try {
      const job = await uploadTo(templateUploadPlace(to), file, "template-zip", {}, {
        signal: end.signal,
        onProgress: (p) => update({ percent: p.percent }),
        onJobAccepted: () => {
          update({ unpacking: true, percent: 0 });
          void lookAtTransfer();
        },
        onFinishing: (now) => {
          result = now.result;
          update({ percent: Math.round(now.progress ?? 0) });
        },
      });
      const count = typeof job.result?.files === "number" ? job.result.files : 0;
      toast.success(t("networkTemplates.unpacked", { file: file.name, count }));
    } catch (err) {
      if (!(err instanceof UploadError && err.kind === "cancelled")) {
        const why = templateUploadText(err, t, t("networkTemplates.uploadFailed"));
        const { written, of } = result ?? {};
        toast.error(
          typeof written === "number" && typeof of === "number" ? t("networkTemplates.zip.cutOff", { written, of, why }) : why,
        );
      }
    } finally {
      zipEnd.current = null;
      setZip(null);
      setReads((n) => n + 1);
      void lookAtTransfer();
    }
  }

  if (nodes.length === 0) {
    return (
      <EmptyState
        icon={<Layers className="h-6 w-6" />}
        title={t("networkTemplates.noNode")}
        description={t("networkTemplates.noNodeHint")}
        className="py-10"
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">{t("networkTemplates.subtitle")}</p>
        {nodes.length > 1 && (
          <div className="w-full sm:w-56">
            <Label htmlFor="template-node">{t("networkTemplates.node")}</Label>
            <Select
              value={nodeId}
              onValueChange={(id) => {
                setOpened(null);
                setNodeId(id);
              }}
            >
              <SelectTrigger id="template-node" className="mt-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {nodes.map((n) => (
                  <SelectItem key={n.id} value={n.id}>
                    {n.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
      </div>

      <div role="status" className="empty:hidden">
        {transfer && (
          <div className="flex items-start gap-3 rounded-xl border border-warning/40 bg-warning-muted px-4 py-3 text-sm">
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-warning motion-reduce:animate-none" aria-hidden />
            <div className="min-w-0 space-y-1 break-words">
              <p className="font-medium">{t(`networkTemplates.transfer.${transfer.kind}`, { template: transfer.template })}</p>
              <p className="text-muted-foreground">
                {(transfer.kind === "upload" || transfer.kind === "unpack") && `${t("networkTemplates.transfer.writing")} `}
                {t("networkTemplates.transfer.slow")}
              </p>
            </div>
          </div>
        )}
      </div>

      {zip && <ZipProgress zip={zip} onCancel={() => zipEnd.current?.abort()} />}

      {opened ? (
        <OpenedTemplate
          key={templateUrl(opened)}
          at={opened}
          reads={reads}
          zipRunning={zip !== null}
          packing={packing !== null}
          onBack={() => setOpened(null)}
          onRefresh={() => setReads((n) => n + 1)}
          onDownloadZip={() => void downloadZip(opened)}
          onUnpackZip={(file) => void unpackZip(opened, file)}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={cn("mr-2 h-4 w-4", loading && "animate-spin motion-reduce:animate-none")} />
              {t("networkTemplates.refresh")}
            </Button>
            <Button size="sm" className="shadow-z1" disabled={!storages?.length} onClick={() => setCreating(true)}>
              <Plus className="mr-2 h-4 w-4" />
              {t("networkTemplates.create")}
            </Button>
          </div>

          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          {!storages && loading && (
            <div className="space-y-2">
              <span className="sr-only">{t("networkTemplates.loading")}</span>
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-14 rounded-xl" />
              ))}
            </div>
          )}
          {storages?.every((s) => s.templates.length === 0) && (
            <EmptyState
              icon={<Layers className="h-6 w-6" />}
              title={t("networkTemplates.none")}
              description={t("networkTemplates.noneHint")}
              className="py-10"
            />
          )}

          {storages
            ?.filter((s) => s.templates.length > 0)
            .map((storage) => (
              <section key={storage.name} aria-label={t("networkTemplates.storage", { name: storage.name })} className="space-y-2">
                {storages.length > 1 && (
                  <h2 className="text-sm font-semibold">{t("networkTemplates.storage", { name: storage.name })}</h2>
                )}
                <Card>
                  <CardContent className="divide-y divide-border p-0">
                    {storage.templates.map((one, i) =>
                      one.usable ? (
                        <TemplateRow
                          key={i}
                          name={shortName(one)}
                          label={<TemplateNameText {...one} />}
                          packing={packing === templateUrl(at(storage.name, one))}
                          locked={packing !== null}
                          onOpen={() => setOpened(at(storage.name, one))}
                          onDownload={() => void downloadZip(at(storage.name, one))}
                          onDelete={() => setDeleting(at(storage.name, one))}
                        />
                      ) : (
                        <div key={i} data-testid="template-row" className="flex min-w-0 flex-col px-4 py-3 opacity-60">
                          <TemplateNameText {...one} />
                          <span className="text-xs text-muted-foreground">{t("networkTemplates.unusable")}</span>
                        </div>
                      ),
                    )}
                  </CardContent>
                </Card>
                {storage.more && <p className="text-xs text-muted-foreground">{t("networkTemplates.more")}</p>}
              </section>
            ))}
        </>
      )}

      {creating && storages && (
        <CreateTemplateDialog
          networkKey={networkKey}
          nodeId={nodeId}
          storages={storages.map((s) => s.name)}
          onClose={() => setCreating(false)}
          onCreated={(made) => {
            setCreating(false);
            setOpened(made);
            void load();
          }}
        />
      )}
      {deleting && (
        <DeleteTemplateDialog
          at={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function TemplateRow({
  name,
  label,
  packing,
  locked,
  onOpen,
  onDownload,
  onDelete,
}: {
  name: string;
  label: React.ReactNode;
  packing: boolean;
  locked: boolean;
  onOpen: () => void;
  onDownload: () => void;
  onDelete: () => void;
}) {
  const { t } = useLocale();
  return (
    <div data-testid="template-row" className="flex items-center gap-1 px-2 py-1.5">
      <button
        type="button"
        aria-label={t("networkTemplates.open", { name })}
        onClick={onOpen}
        className="focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent/60"
      >
        <Layers className="h-4 w-4 shrink-0 text-brand" aria-hidden />
        {label}
      </button>
      <Button
        variant="ghost"
        size="sm"
        aria-label={t("networkTemplates.downloadZipOf", { name })}
        title={t("networkTemplates.downloadZip")}
        disabled={locked}
        onClick={onDownload}
      >
        {packing ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Download className="h-4 w-4" />}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        aria-label={t("networkTemplates.delete", { name })}
        title={t("networkTemplates.deleteButton")}
        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        onClick={onDelete}
      >
        <Trash2 className="h-4 w-4" />
      </Button>
    </div>
  );
}

function ZipProgress({ zip, onCancel }: { zip: ZipUpload; onCancel: () => void }) {
  const { t } = useLocale();
  const percent = uploadPercent(zip.percent, zip.unpacking);
  return (
    <div className="space-y-2 rounded-xl border border-border bg-card/50 px-4 py-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate" title={zip.file}>
          {t(zip.unpacking ? "networkTemplates.unpackingZip" : "networkTemplates.uploadingZip", {
            file: zip.file,
            percent: zip.percent,
          })}
        </span>
        {!zip.unpacking && (
          <Button variant="ghost" size="sm" aria-label={t("networkTemplates.cancelUpload")} onClick={onCancel}>
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={zip.file}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 overflow-hidden rounded bg-muted"
      >
        <div className="h-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
