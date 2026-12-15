"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, ShieldAlert } from "lucide-react";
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
import { useNetworkNodeWait } from "@/lib/hooks/use-network-node-wait";
import { addNetworkNode, isProxyPortText, NODE_NAME, type AddedNode } from "./add-node";
import { InstallCommand, NodeWaitStatus } from "./install-command";

/**
 * Adds a CloudNet node to a network from its Nodes tab (the only place that
 * does, #57): a name and a proxy port, then the install command, shown
 * once, and a wait until the node is online. Closing it says whether a node
 * was added, so the list asks again.
 *
 * With `fixedName` it asks for a new command for the node of that name that
 * still waits for its install: the name cannot be changed.
 *
 * An answer that comes after the dialog was closed is not shown (its install
 * command must not be in the dialog opened next); `onAdded` still says that a
 * node was added.
 */
export function AddNetworkNodeDialog({
  networkKey,
  open,
  fixedName,
  onClose,
  onAdded,
}: {
  networkKey: string;
  open: boolean;
  fixedName?: string;
  onClose: (changed: boolean) => void;
  /** A node was added (or got a new command), also when its answer came after the dialog was closed. */
  onAdded?: () => void;
}) {
  const { t } = useLocale();
  const [name, setName] = useState("");
  const [proxyPort, setProxyPort] = useState("25565");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<AddedNode | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Which opening of the dialog an answer belongs to.
  const opening = useRef(0);
  useEffect(() => () => void (opening.current += 1), []);

  useEffect(() => {
    opening.current += 1;
    if (open) setName(fixedName ?? "");
    if (!open) {
      setName("");
      setProxyPort("25565");
      setError(null);
      setAdded(null);
      setBusy(false);
    }
  }, [open, fixedName]);

  const waiting = useNetworkNodeWait(networkKey, open && added ? added.nodeId : null);
  useEffect(() => {
    if (!added || waiting !== "pending") return;
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [added, waiting]);

  const valid = NODE_NAME.test(name) && isProxyPortText(proxyPort);

  const submit = async (nodeName: string) => {
    const mine = opening.current;
    setBusy(true);
    setError(null);
    const result = await addNetworkNode(networkKey, nodeName, Number(proxyPort.trim()), t);
    if (result.ok) onAdded?.();
    if (mine !== opening.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.text);
      return;
    }
    setAdded(result.added);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose(!!added)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{fixedName ? t("networks.nodes.dialog.againTitle", { name: fixedName }) : t("networks.nodes.dialog.title")}</DialogTitle>
          <DialogDescription>{t(fixedName ? "networks.nodes.dialog.againDescription" : "networks.nodes.dialog.description")}</DialogDescription>
        </DialogHeader>

        {!added ? (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid && !busy) void submit(name);
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="network-node-name">{t("networks.wizard.nodeName")}</Label>
              <Input
                id="network-node-name"
                value={name}
                autoFocus={!fixedName}
                readOnly={!!fixedName}
                autoComplete="off"
                maxLength={40}
                placeholder={t("networks.nodes.dialog.namePlaceholder")}
                onChange={(e) => setName(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t("networks.wizard.nodeNameHint")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="network-node-port">{t("networks.wizard.proxyPort")}</Label>
              <Input
                id="network-node-port"
                inputMode="numeric"
                autoComplete="off"
                maxLength={5}
                className="w-32"
                value={proxyPort}
                onChange={(e) => setProxyPort(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {isProxyPortText(proxyPort) ? t("networks.wizard.proxyPortHint") : t("networks.wizard.portRule")}
              </p>
            </div>
            <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-warning">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t("networks.install.rootWarning")}</span>
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onClose(false)}>
                {t("networks.nodes.cancel")}
              </Button>
              <Button type="submit" disabled={!valid || busy}>
                {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                {t("networks.wizard.createCommand")}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-4">
            <InstallCommand
              command={added.command}
              expiresAt={added.expiresAt}
              busy={busy}
              onNewCommand={waiting === "pending" ? () => void submit(added.nodeName) : undefined}
            />
            <NodeWaitStatus state={waiting} nodeName={added.nodeName} expired={now > Date.parse(added.expiresAt)} />
            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" onClick={() => onClose(true)}>
                {t("networks.nodes.close")}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
