"use client";

import { useMemo, useRef, useState } from "react";
import { ArrowLeft, Copy, Download, FolderArchive, Loader2, RefreshCw } from "lucide-react";
import { FileManager } from "@/components/files/file-manager";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useLocale } from "@/context/locale-context";
import { templateFileSource, type TemplateAt } from "./template-file-source";

/** A template as its users call it: its storage is said only where there are several. */
export const shortName = (t: { prefix: string; name: string }) => `${t.prefix}/${t.name}`;

export function TemplateNameText({ prefix, name }: { prefix: string; name: string }) {
  return (
    <span className="min-w-0 truncate text-sm" title={shortName({ prefix, name })}>
      <span className="text-muted-foreground">{prefix}/</span>
      <span className="font-medium">{name}</span>
    </span>
  );
}

/** The files of one template, and the template as a zip either way (#60). */
export function OpenedTemplate({
  at,
  reads,
  zipRunning,
  packing,
  onBack,
  onRefresh,
  onDownloadZip,
  onUnpackZip,
  onChanged,
  onCopy,
}: {
  at: TemplateAt;
  /** Counts up to have the files read anew. */
  reads: number;
  zipRunning: boolean;
  packing: boolean;
  onBack: () => void;
  onRefresh: () => void;
  onDownloadZip: () => void;
  onUnpackZip: (file: File) => void;
  /** One of its files was changed here. The same function each time, or the files are read anew. */
  onChanged: (at: TemplateAt) => void;
  /** Asks whether the other nodes shall get it as it is here; none where they have no copy of their own. */
  onCopy?: () => void;
}) {
  const { t } = useLocale();
  const [found, setFound] = useState<{ leftOut: number; problem: string | null }>({ leftOut: 0, problem: null });
  const [chosen, setChosen] = useState<File | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const { networkKey, nodeId, storage, prefix, name } = at;
  const source = useMemo(() => {
    const here = { networkKey, nodeId, storage, prefix, name };
    return templateFileSource(here, t, reads, setFound, () => onChanged(here));
  }, [networkKey, nodeId, storage, prefix, name, t, reads, onChanged]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="mr-1 h-4 w-4" />
          {t("networkTemplates.back")}
        </Button>
        <h2 className="flex min-w-0 flex-1">
          <TemplateNameText prefix={prefix} name={name} />
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="mr-2 h-4 w-4" />
            {t("networkTemplates.refresh")}
          </Button>
          <Button variant="outline" size="sm" disabled={zipRunning} onClick={() => picker.current?.click()}>
            <FolderArchive className="mr-2 h-4 w-4" />
            {t("networkTemplates.uploadZip")}
          </Button>
          <input
            ref={picker}
            type="file"
            accept=".zip,application/zip"
            data-testid="template-zip"
            className="hidden"
            onChange={(e) => {
              setChosen(e.target.files?.[0] ?? null);
              e.target.value = "";
            }}
          />
          <Button variant="outline" size="sm" disabled={packing} onClick={onDownloadZip}>
            {packing ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" />
            ) : (
              <Download className="mr-2 h-4 w-4" />
            )}
            {t("networkTemplates.downloadZip")}
          </Button>
          {onCopy && (
            <Button variant="outline" size="sm" onClick={onCopy}>
              <Copy className="mr-2 h-4 w-4" />
              {t("networkTemplates.copy.button")}
            </Button>
          )}
        </div>
      </div>
      <div className="max-w-3xl space-y-1 text-xs text-muted-foreground">
        <p>{t("networkTemplates.explain")}</p>
        <p>{t("networkTemplates.warnTrust")}</p>
      </div>
      {found.problem && (
        <p role="alert" className="text-sm text-destructive">
          {found.problem}
        </p>
      )}
      {found.leftOut > 0 && <p className="text-sm text-warning">{t("networkTemplates.leftOut", { count: found.leftOut })}</p>}

      <FileManager source={source} />

      {chosen && (
        <Dialog open onOpenChange={(open) => !open && setChosen(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="break-words">
                {t("networkTemplates.uploadZipTitle", { file: chosen.name, name: shortName(at) })}
              </DialogTitle>
              <DialogDescription>{t("networkTemplates.uploadZipDesc")}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setChosen(null)}>
                {t("networkTemplates.cancel")}
              </Button>
              <Button
                onClick={() => {
                  onUnpackZip(chosen);
                  setChosen(null);
                }}
              >
                {t("networkTemplates.uploadZipButton")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
