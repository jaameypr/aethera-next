"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowLeft, Upload, FileIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useLocale } from "@/context/locale-context";
import { sizeText } from "@/host/rules/sizes";
import {
  discardChunks,
  finishRefusal,
  keptChunks,
  refusal,
  uploadChunked,
  UploadError,
  uploadErrorText,
  type UploadProgress,
} from "@/lib/utils/upload-chunked";

const IDENTIFIER_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Where the pieces of a file go. */
const CHUNKS = "/api/files/chunk";

export interface UploadFormProps {
  /** Bytes the user's files and uploads under way take, and the most they may. */
  used: number;
  limit: number;
  /** The most one file may have. */
  fileMax: number;
}

/** Asks the panel whether it would take the file, before anything of it is sent. Throws its refusal. */
async function askFirst(file: File, identifier: string): Promise<void> {
  const res = await fetch("/api/files/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename: file.name, identifier, size: file.size }),
  });
  if (!res.ok) throw refusal(res.status, await res.json().catch(() => ({})));
}

export function UploadForm({ used, limit, fileMax }: UploadFormProps) {
  const { t } = useLocale();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [identifier, setIdentifier] = useState("");
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const work = useRef<AbortController | null>(null);

  // The file goes with the page: an upload under way stops, and the panel
  // lets go of one it kept when its disk was full.
  useEffect(
    () => () => {
      work.current?.abort();
      discardChunks(CHUNKS);
    },
    [],
  );

  const identifierError =
    identifier && !IDENTIFIER_RE.test(identifier)
      ? t("verzeichnis.upload.identifierError")
      : null;

  const free = Math.max(0, limit - used);
  let fileError: string | null = null;
  if (file && file.size > fileMax) fileError = t("uploads.fileTooLarge", { size: sizeText(fileMax) });
  // What the panel kept of an upload is in `used`: it goes on, or is let go of first.
  else if (file && !uploading && keptChunks(CHUNKS) === 0 && file.size > free) {
    fileError = t("verzeichnis.upload.overLimit", { size: sizeText(file.size), free: sizeText(free) });
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (uploading) return;
    const dropped = e.dataTransfer.files?.[0];
    if (dropped) setFile(dropped);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !identifier || identifierError || fileError) return;

    const controller = new AbortController();
    work.current = controller;
    setUploading(true);
    setProgress({ loaded: 0, total: file.size, percent: 0 });
    try {
      // One the panel kept counts as under way: its next piece asks for the room.
      if (keptChunks(CHUNKS) === 0) await askFirst(file, identifier);
      const { status, body } = await uploadChunked(
        file,
        CHUNKS,
        "/api/files/finish",
        { identifier, type: file.type },
        setProgress,
        {
          cancelUrl: CHUNKS,
          signal: controller.signal,
          finalizeAgain: true,
          // Taken while the file was sent: another one finishes it.
          keepOn: ["IDENTIFIER_TAKEN"],
        },
      );
      if (status < 200 || status >= 300) throw finishRefusal(status, body);
      toast.success(t("verzeichnis.upload.uploadSuccess"));
      if (!controller.signal.aborted) router.push("/verzeichnis/dateien");
    } catch (err) {
      // Stopped by the user, or with the page: nothing went wrong.
      if (controller.signal.aborted && err instanceof UploadError && err.kind === "cancelled") return;
      toast.error(uploadErrorText(err, t, t("verzeichnis.upload.uploadFailed")));
      // What is taken may be another number by now.
      router.refresh();
    } finally {
      work.current = null;
      setUploading(false);
      setProgress(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="icon" asChild>
          <Link href="/verzeichnis">
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-[1.75rem] font-semibold leading-tight tracking-tight">{t("verzeichnis.upload.title")}</h1>
          <p className="text-sm text-muted-foreground">
            {t("verzeichnis.upload.autoDelete")}
          </p>
        </div>
      </div>

      <Card className="max-w-lg">
        <CardHeader>
          <CardTitle className="text-base">{t("verzeichnis.upload.uploadCard")}</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Identifier */}
            <div className="space-y-1">
              <Label htmlFor="identifier">{t("verzeichnis.upload.identifierLabel")}</Label>
              <Input
                id="identifier"
                placeholder={t("verzeichnis.upload.identifierPlaceholder")}
                className="font-mono"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value.toLowerCase())}
              />
              {identifierError && (
                <p className="text-xs text-destructive">{identifierError}</p>
              )}
              <p className="text-xs text-muted-foreground">
                {t("verzeichnis.upload.identifierHint")}
              </p>
            </div>

            {/* File picker */}
            <div className="space-y-1">
              <Label>{t("verzeichnis.upload.fileLabel")}</Label>
              <div
                className={`cursor-pointer rounded-md border-2 border-dashed p-6 text-center transition-[border-color,background-color,box-shadow] duration-200 ${
                  dragOver
                    ? "border-brand bg-brand-muted/40 ring-2 ring-brand/40"
                    : file
                      ? "border-brand/60 bg-brand-muted/20"
                      : "border-input hover:border-input"
                }`}
                onClick={() => !uploading && inputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!uploading) setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
              >
                {file ? (
                  <div className="flex items-center justify-center gap-3">
                    <FileIcon className="h-8 w-8 shrink-0 text-brand" />
                    <div className="text-left">
                      <p className="text-sm font-medium">{file.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {sizeText(file.size)}
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <Upload
                      className={`mx-auto h-8 w-8 transition-colors ${
                        dragOver ? "text-brand" : "text-muted-foreground"
                      }`}
                    />
                    <p className="text-sm text-muted-foreground">
                      {t("verzeichnis.upload.clickToSelect")}
                    </p>
                  </div>
                )}
              </div>
              <input
                ref={inputRef}
                type="file"
                className="hidden"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
              {fileError && <p className="text-xs text-destructive">{fileError}</p>}
              <p className="text-xs text-muted-foreground">
                {t("verzeichnis.upload.usage", { used: sizeText(used), limit: sizeText(limit) })}
              </p>
            </div>

            {uploading && progress !== null && (
              <div className="space-y-1.5">
                <div
                  className="h-2 overflow-hidden rounded-full bg-secondary"
                  role="progressbar"
                  aria-label={t("verzeichnis.upload.uploading")}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress.percent}
                >
                  <div
                    className="h-full rounded-full bg-brand transition-[width] duration-200 ease-out"
                    style={{ width: `${progress.percent}%` }}
                  />
                </div>
                <p className="text-center text-xs text-muted-foreground">
                  {t("verzeichnis.upload.sent", {
                    percent: progress.percent,
                    loaded: sizeText(progress.loaded),
                    total: sizeText(progress.total),
                  })}
                </p>
              </div>
            )}

            <div className="flex gap-2">
              <Button
                type="submit"
                variant="brand"
                disabled={uploading || !file || !identifier || !!identifierError || !!fileError}
                className="flex-1"
              >
                <Upload className="mr-1.5 h-4 w-4" />
                {uploading ? t("verzeichnis.upload.uploading") : t("verzeichnis.upload.uploadBtn")}
              </Button>
              {uploading && (
                <Button type="button" variant="outline" onClick={() => work.current?.abort()}>
                  {t("common.cancel")}
                </Button>
              )}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
