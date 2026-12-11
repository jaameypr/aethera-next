"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { cn } from "@/lib/utils";
import { RoutingFields } from "./routing-fields";

export interface ProjectOption {
  key: string;
  name: string;
}

export interface NodeSettingsTarget {
  id: string;
  name: string;
  address?: string | null;
  seenAddress?: string | null;
  playersDomain?: string | null;
  allowedProjects?: string[] | null;
}

/**
 * A node's settings: the address players connect to (the address its runner
 * last connected from is offered) and the projects that may place servers on
 * it, all of them unless limited.
 */
export function NodeSettingsDialog({
  node,
  projects,
  onClose,
}: {
  node: NodeSettingsTarget | null;
  projects: ProjectOption[];
  onClose: (changed: boolean) => void;
}) {
  const { t } = useLocale();
  const [address, setAddress] = useState("");
  const [limited, setLimited] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // The domain saves by itself; the list must be read again when the dialog closes.
  const domainSaved = useRef(false);

  useEffect(() => {
    if (!node) return;
    setAddress(node.address ?? "");
    setLimited(node.allowedProjects != null);
    setChosen(new Set(node.allowedProjects ?? []));
    setBusy(false);
    domainSaved.current = false;
  }, [node]);

  const save = async () => {
    if (!node) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/nodes/${node.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          address: address.trim(),
          allowedProjects: limited ? [...chosen] : null,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? t("admin.nodes.errors.save"));
      }
      toast.success(t("admin.nodes.savedToast", { name: node.name }));
      onClose(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("admin.nodes.errors.save"));
      setBusy(false);
    }
  };

  const seen = node?.seenAddress && node.seenAddress !== address.trim() ? node.seenAddress : null;
  const choices = [
    { limited: false, label: t("admin.nodes.allProjects") },
    { limited: true, label: t("admin.nodes.someProjects") },
  ];

  return (
    <Dialog open={!!node} onOpenChange={(next) => !next && onClose(domainSaved.current)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("admin.nodes.settingsTitle", { name: node?.name ?? "" })}</DialogTitle>
          <DialogDescription>{t("admin.nodes.settingsDesc")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="space-y-1.5">
            <Label htmlFor="node-address">{t("admin.nodes.addressLabel")}</Label>
            <Input
              id="node-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={t("admin.nodes.addressPlaceholder")}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
            <p className="text-xs text-muted-foreground">{t("admin.nodes.addressHint")}</p>
            {seen && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{t("admin.nodes.seenHint", { address: seen })}</span>
                <Button type="button" variant="outline" size="sm" className="h-7" onClick={() => setAddress(seen)}>
                  {t("admin.nodes.useSeen", { address: seen })}
                </Button>
              </div>
            )}
          </div>

          {node && (
            <RoutingFields
              key={node.id}
              hostId={node.id}
              domain={node.playersDomain ?? null}
              address={node.address ?? node.seenAddress ?? null}
              onSaved={() => {
                domainSaved.current = true;
              }}
            />
          )}

          <div className="space-y-2">
            <Label>{t("admin.nodes.projectsLabel")}</Label>
            <div role="radiogroup" aria-label={t("admin.nodes.projectsLabel")} className="grid gap-2 sm:grid-cols-2">
              {choices.map((choice) => (
                <button
                  key={String(choice.limited)}
                  type="button"
                  role="radio"
                  aria-checked={limited === choice.limited}
                  onClick={() => setLimited(choice.limited)}
                  className={cn(
                    "rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    limited === choice.limited ? "border-brand bg-brand-muted/40 font-medium" : "border-border hover:border-brand/50",
                  )}
                >
                  {choice.label}
                </button>
              ))}
            </div>
            {limited && (
              <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
                {projects.length === 0 && (
                  <p className="px-1 py-2 text-xs text-muted-foreground">{t("admin.nodes.noProjects")}</p>
                )}
                {projects.map((project) => {
                  const id = `node-project-${project.key}`;
                  return (
                    <label key={project.key} htmlFor={id} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-muted/50">
                      <Checkbox
                        id={id}
                        checked={chosen.has(project.key)}
                        onCheckedChange={(on) =>
                          setChosen((prev) => {
                            const next = new Set(prev);
                            if (on) next.add(project.key);
                            else next.delete(project.key);
                            return next;
                          })
                        }
                      />
                      <span className="text-sm">{project.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">{project.key}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onClose(domainSaved.current)} disabled={busy}>
            {t("admin.nodes.cancel")}
          </Button>
          <Button onClick={() => void save()} disabled={busy}>
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {t("admin.nodes.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
