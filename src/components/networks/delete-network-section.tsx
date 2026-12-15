"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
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
import { networkErrorText } from "./error-text";
import { UninstallCommands, type CloudnetUninstall } from "./node-commands";

/** What GET /api/networks/<key>/deletion answers. */
interface Deletion {
  allowed: boolean;
  inTheWay: { name: string; state: "active" | "pending" }[];
  members: number;
  revoked: string[];
  uninstall: CloudnetUninstall;
}

/**
 * Deleting the network, at the end of its Settings tab (#65): what stands in
 * the way, then a dialog that says what goes and what stays, shows the
 * uninstall commands, and asks for the network's name. The server checks
 * all of it again. An owner who may not manage the panel's nodes
 * (`canManageNodes`) is told to ask for the revoking.
 */
export function DeleteNetworkSection({
  networkKey,
  networkName,
  canManageNodes,
}: {
  networkKey: string;
  networkName: string;
  canManageNodes: boolean;
}) {
  const { t } = useLocale();
  const router = useRouter();
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/networks/${networkKey}/deletion`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as Deletion;
      if (!mounted.current) return;
      setDeletion(body);
      setFailed(false);
    } catch {
      if (mounted.current) setFailed(true);
    }
  }, [networkKey]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/networks/${networkKey}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: typed }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        setError(networkErrorText(body, t, t("networkUpdates.remove.failed")));
        void load();
        return;
      }
      toast.success(t("networkUpdates.remove.deleted", { name: networkName }));
      router.replace("/networks");
      router.refresh();
    } catch {
      setError(t("networkUpdates.remove.failed"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const blocked = (deletion?.inTheWay.length ?? 0) > 0;
  const ready = !!deletion && deletion.allowed && !blocked;

  return (
    <section
      aria-labelledby="delete-network-title"
      className="max-w-2xl rounded-xl border border-destructive/30 bg-destructive-muted/30 p-4"
    >
      <div className="flex flex-wrap items-start gap-3">
        <div className="rounded-md bg-destructive-muted p-2">
          <AlertTriangle aria-hidden className="h-4 w-4 text-destructive" />
        </div>
        <div className="min-w-0 flex-1 basis-60 space-y-2">
          <h2 id="delete-network-title" className="text-sm font-semibold text-destructive">
            {t("networkUpdates.remove.title")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("networkUpdates.remove.desc")}</p>
          {failed && <p className="text-sm text-destructive">{t("networkUpdates.remove.loadFailed")}</p>}
          {deletion && !deletion.allowed && <p className="text-sm">{t("networkUpdates.remove.ownerOnly")}</p>}
          {deletion?.allowed && blocked && (
            <div className="space-y-1 text-sm">
              <p>{t(canManageNodes ? "networkUpdates.remove.inTheWay" : "networkUpdates.remove.inTheWayAsk")}</p>
              <ul className="list-disc pl-5">
                {deletion.inTheWay.map((node) => (
                  <li key={node.name} className="break-words">
                    {node.name} <span className="text-muted-foreground">({t(`networkUpdates.remove.${node.state}`)})</span>
                  </li>
                ))}
              </ul>
              <Link href={`/networks/${networkKey}/nodes`} className="font-medium text-brand underline-offset-4 hover:underline">
                {t("networkUpdates.remove.toNodes")}
              </Link>
            </div>
          )}
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!ready}
          className="ml-auto shrink-0 border-destructive/40 text-destructive hover:bg-destructive-muted hover:text-destructive"
          onClick={() => {
            setTyped("");
            setError(null);
            setOpen(true);
          }}
        >
          <Trash2 className="mr-1.5 h-4 w-4" />
          {t("networkUpdates.remove.button")}
        </Button>
      </div>

      <Dialog open={open} onOpenChange={(next) => !next && !busy && setOpen(false)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("networkUpdates.remove.dialog.title", { name: networkName })}</DialogTitle>
            <DialogDescription>{t("networkUpdates.remove.dialog.desc")}</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            {deletion && deletion.members > 0 && (
              <li>
                {deletion.members === 1
                  ? t("networkUpdates.remove.dialog.memberOne")
                  : t("networkUpdates.remove.dialog.members", { count: String(deletion.members) })}
              </li>
            )}
            <li>{t("networkUpdates.remove.dialog.backups")}</li>
            <li>{t("networkUpdates.remove.dialog.log")}</li>
          </ul>
          {deletion && (
            <div className="space-y-2">
              <p className="text-sm">{t("networkUpdates.remove.dialog.machines")}</p>
              <UninstallCommands commands={deletion.uninstall} />
            </div>
          )}
          <form
            id="delete-network-form"
            className="space-y-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed === networkName && !busy) void remove();
            }}
          >
            <Label htmlFor="delete-network-name">{t("networkUpdates.remove.dialog.confirm", { name: networkName })}</Label>
            <Input id="delete-network-name" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
          </form>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              {t("networkUpdates.remove.dialog.cancel")}
            </Button>
            <Button type="submit" form="delete-network-form" variant="destructive" disabled={typed !== networkName || busy}>
              {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Trash2 className="mr-1.5 h-4 w-4" />}
              {t("networkUpdates.remove.dialog.submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
