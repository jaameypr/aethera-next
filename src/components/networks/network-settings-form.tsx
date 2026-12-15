"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import { networkErrorText } from "./error-text";

const NAME_MAX = 40;
const DESCRIPTION_MAX = 500;

/**
 * The Settings tab (#57): the network's name and description, and its key
 * and pinned CloudNet version, which are shown and not changed. There is no
 * delete here (it comes with its own issue).
 */
export function NetworkSettingsForm({
  networkKey,
  name: initialName,
  description: initialDescription,
  cloudnetVersion = null,
}: {
  networkKey: string;
  name: string;
  description: string;
  cloudnetVersion?: string | null;
}) {
  const { t } = useLocale();
  const router = useRouter();
  const [saved, setSaved] = useState({ name: initialName, description: initialDescription });
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: "name" | "description" | "form"; text: string } | null>(null);

  const nameOk = name.trim().length >= 1 && name.trim().length <= NAME_MAX;
  const descriptionOk = description.trim().length <= DESCRIPTION_MAX;
  const changed = name !== saved.name || description !== saved.description;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, description }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const field = body.code === "BAD_NAME" ? "name" : body.code === "BAD_DESCRIPTION" ? "description" : "form";
        setError({ field, text: networkErrorText(body, t, t("networks.settings.errors.save")) });
        return;
      }
      const kept = {
        name: typeof body.name === "string" ? body.name : name.trim(),
        description: typeof body.description === "string" ? body.description : description.trim(),
      };
      setSaved(kept);
      setName(kept.name);
      setDescription(kept.description);
      toast.success(t("networks.settings.saved"));
      // The page's title and the breadcrumb come from the server.
      router.refresh();
    } catch {
      setError({ field: "form", text: t("networks.settings.errors.save") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="max-w-2xl">
      <CardContent className="space-y-5 p-6">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (nameOk && descriptionOk && changed && !busy) void save();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="network-settings-name">{t("networks.settings.name")}</Label>
            <Input
              id="network-settings-name"
              value={name}
              autoComplete="off"
              maxLength={NAME_MAX}
              aria-invalid={!nameOk || error?.field === "name"}
              onChange={(e) => setName(e.target.value)}
            />
            {(!nameOk || error?.field === "name") && (
              <p className="text-sm text-destructive">
                {error?.field === "name" ? error.text : t("networks.errors.badName")}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="network-settings-description">{t("networks.settings.description")}</Label>
            <textarea
              id="network-settings-description"
              value={description}
              rows={4}
              aria-invalid={!descriptionOk || error?.field === "description"}
              className="flex w-full rounded-md border border-input bg-control px-3 py-2 text-sm shadow-z1 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25"
              onChange={(e) => setDescription(e.target.value)}
            />
            <div className="flex justify-between gap-2">
              <p className="text-sm text-destructive">
                {error?.field === "description" ? error.text : !descriptionOk ? t("networks.errors.badDescription") : ""}
              </p>
              <p className="text-xs tabular-nums text-muted-foreground">
                {description.length} / {DESCRIPTION_MAX}
              </p>
            </div>
          </div>

          {error?.field === "form" && <p className="text-sm text-destructive">{error.text}</p>}

          <div className="flex justify-end">
            <Button type="submit" disabled={!nameOk || !descriptionOk || !changed || busy}>
              {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Save className="mr-1.5 h-4 w-4" />}
              {t("networks.settings.save")}
            </Button>
          </div>
        </form>

        <dl className="grid gap-3 border-t border-border pt-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-muted-foreground">{t("networks.settings.key")}</dt>
            <dd className="font-mono">{networkKey}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">{t("networks.settings.cloudnetVersion")}</dt>
            <dd className="font-mono">{cloudnetVersion ?? t("networks.settings.versionUnknown")}</dd>
          </div>
        </dl>
        <p className="text-xs text-muted-foreground">{t("networks.settings.readOnlyHint")}</p>
      </CardContent>
    </Card>
  );
}
