"use client";

import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useLocale } from "@/context/locale-context";
import { templateErrorText } from "./template-error-text";
import { codeOf, templateUrl, type TemplateAt } from "./template-file-source";
import { shortName } from "./template-files";

/** One part of a template's name, as the panel takes it. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.~-]{0,63}$/;

export function CreateTemplateDialog({
  networkKey,
  nodeId,
  storages,
  onClose,
  onCreated,
}: {
  networkKey: string;
  nodeId: string;
  storages: string[];
  onClose: () => void;
  onCreated: (made: TemplateAt) => void;
}) {
  const { t } = useLocale();
  const [storage, setStorage] = useState(storages[0]);
  const [prefix, setPrefix] = useState("");
  const [name, setName] = useState("default");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const made = { storage, prefix: prefix.trim(), name: name.trim() };
    if (!NAME.test(made.prefix) || !NAME.test(made.name)) {
      setProblem(t("networkTemplates.errors.templateName"));
      return;
    }
    setBusy(true);
    setProblem(null);
    const res = await fetch(`/api/networks/${networkKey}/templates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ node: nodeId, ...made }),
    }).catch(() => null);
    if (res?.ok) {
      toast.success(t("networkTemplates.created", { name: shortName(made) }));
      onCreated({ networkKey, nodeId, ...made });
      return;
    }
    setProblem(templateErrorText(res && (await codeOf(res)), t));
    setBusy(false);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <form onSubmit={create} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t("networkTemplates.create")}</DialogTitle>
            <DialogDescription>{t("networkTemplates.createDesc")}</DialogDescription>
          </DialogHeader>
          {storages.length > 1 && (
            <div className="space-y-1">
              <Label htmlFor="template-storage">{t("networkTemplates.storageLabel")}</Label>
              <Select value={storage} onValueChange={setStorage}>
                <SelectTrigger id="template-storage">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {storages.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="template-prefix">{t("networkTemplates.prefix")}</Label>
            <Input
              id="template-prefix"
              value={prefix}
              maxLength={64}
              autoFocus
              aria-describedby="template-prefix-hint"
              onChange={(e) => setPrefix(e.target.value)}
            />
            <p id="template-prefix-hint" className="text-xs text-muted-foreground">
              {t("networkTemplates.prefixHint")}
            </p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="template-name">{t("networkTemplates.name")}</Label>
            <Input
              id="template-name"
              value={name}
              maxLength={64}
              aria-describedby="template-name-hint"
              onChange={(e) => setName(e.target.value)}
            />
            <p id="template-name-hint" className="text-xs text-muted-foreground">
              {t("networkTemplates.nameHint")}
            </p>
          </div>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("networkTemplates.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" />}
              {t("networkTemplates.createButton")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Asks before a template is deleted, and says what CloudNet does with links in it: it empties what they lead to. */
export function DeleteTemplateDialog({ at, onClose, onDeleted }: { at: TemplateAt; onClose: () => void; onDeleted: () => void }) {
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function remove() {
    setBusy(true);
    setProblem(null);
    const res = await fetch(templateUrl(at), { method: "DELETE" }).catch(() => null);
    if (res?.ok) {
      toast.success(t("networkTemplates.deleted", { name: shortName(at) }));
      onDeleted();
      return;
    }
    setProblem(templateErrorText(res && (await codeOf(res)), t));
    setBusy(false);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="break-words">{t("networkTemplates.deleteTitle", { name: shortName(at) })}</DialogTitle>
          <DialogDescription>{t("networkTemplates.deleteDesc")}</DialogDescription>
        </DialogHeader>
        <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <span>{t("networkTemplates.deleteLinks")}</span>
        </div>
        {problem && (
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("networkTemplates.cancel")}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin motion-reduce:animate-none" /> : <Trash2 className="mr-1 h-4 w-4" />}
            {t("networkTemplates.deleteButton")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
