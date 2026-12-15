"use client";

import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import { Download, Loader2, RefreshCw } from "lucide-react";
import { FileManager } from "@/components/files/file-manager";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { serviceDownload, serviceFileSource } from "./service-file-source";
import { useNetworkService } from "./service-frame";

/** Has the browser fetch `url` as the file `filename`. */
export function startDownload(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/** The Files tab of a static service (#60): the file manager over its folder on its node. */
export function ServiceFiles() {
  const { t } = useLocale();
  const { networkKey, service } = useNetworkService();
  const { name } = service;
  const [reads, setReads] = useState(0);
  const [fetching, setFetching] = useState(false);
  /** The folders not all of which is shown, with how much is. */
  const [cut, setCut] = useState<Record<string, number>>({});
  const [problem, setProblem] = useState<string | null>(null);

  const onListed = useCallback((folder: string, found: { shown: number; truncated: boolean; problem: string | null }) => {
    if (folder === "") setProblem(found.problem);
    setCut((before) => {
      if (!found.truncated && !(folder in before)) return before;
      const now = { ...before };
      if (found.truncated) now[folder] = found.shown;
      else delete now[folder];
      return now;
    });
  }, []);
  const source = useMemo(() => serviceFileSource({ networkKey, service: name }, t, reads, onListed), [networkKey, name, t, reads, onListed]);

  async function downloadAll() {
    setFetching(true);
    try {
      startDownload(await serviceDownload(networkKey, name, "", t), `${name}.tar.gz`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("networkFiles.errors.generic"));
    } finally {
      setFetching(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="max-w-3xl space-y-1 text-xs text-muted-foreground">
          <p>
            {t("networkFiles.explain")} {t("networkFiles.rewritten")}
          </p>
          <p>
            {t("networkFiles.hidden")} {t("networkFiles.links")}
          </p>
          <p>{t("networkFiles.warnTrust")}</p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setReads((n) => n + 1)}>
            <RefreshCw className="mr-2 h-4 w-4" aria-hidden />
            {t("networkFiles.refresh")}
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={fetching} onClick={() => void downloadAll()}>
            {fetching ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <Download className="mr-2 h-4 w-4" aria-hidden />
            )}
            {t("networkFiles.downloadAll")}
          </Button>
        </div>
      </div>
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {Object.entries(cut).map(([folder, count]) => (
        <p key={folder} role="status" className="break-words text-sm text-warning">
          {t("networkFiles.truncated", { folder: folder || t("networkFiles.topFolder"), count })}
        </p>
      ))}
      <FileManager source={source} />
    </div>
  );
}
