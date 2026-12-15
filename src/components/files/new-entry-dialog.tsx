"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import { FileChangedError } from "./file-source";

/** One name: no path, and nothing a system reads as another folder. The panel checks it again. */
export function isEntryName(name: string): boolean {
  return name.length > 0 && name.length <= 255 && name !== "." && name !== ".." && !/[/\\\p{C}]/u.test(name);
}

/** Asks the name of a new file or folder in `folder` ("" is the top), and says why it was not made. */
export function NewEntryDialog({
  what,
  folder,
  onClose,
  onMake,
}: {
  what: "file" | "folder";
  folder: string;
  onClose: () => void;
  onMake: (path: string) => Promise<void>;
}) {
  const { t } = useLocale();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function make(e: React.FormEvent) {
    e.preventDefault();
    const wanted = name.trim();
    if (!isEntryName(wanted)) {
      setProblem(t("networkTemplates.manager.badName"));
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await onMake(folder ? `${folder}/${wanted}` : wanted);
    } catch (err) {
      setProblem(
        err instanceof FileChangedError
          ? t("networkTemplates.manager.nameTaken")
          : (err instanceof Error && err.message) || t("networkTemplates.manager.makeFailed"),
      );
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-sm">
        <form onSubmit={make} className="space-y-4">
          <DialogHeader>
            <DialogTitle>
              {t(what === "file" ? "networkTemplates.manager.newFile" : "networkTemplates.manager.newFolder")}
            </DialogTitle>
            <DialogDescription>
              {folder
                ? t("networkTemplates.manager.newIn", { folder })
                : t("networkTemplates.manager.newAtTop")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="new-entry-name">{t("networkTemplates.manager.name")}</Label>
            <Input
              id="new-entry-name"
              autoFocus
              autoComplete="off"
              value={name}
              maxLength={255}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={problem !== null}
              aria-describedby={problem ? "new-entry-problem" : undefined}
            />
            {problem && (
              <p id="new-entry-problem" role="alert" className="break-words text-sm text-destructive">
                {problem}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              {t("servers.files.cancel")}
            </Button>
            <Button type="submit" disabled={busy || name.trim() === ""}>
              {t("networkTemplates.manager.make")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
