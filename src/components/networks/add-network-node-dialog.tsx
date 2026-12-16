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
import { Switch } from "@/components/ui/switch";
import { useLocale } from "@/context/locale-context";
import { useNetworkNodeWait } from "@/lib/hooks/use-network-node-wait";
import {
  addNetworkNode,
  isLocalProxyPortText,
  isProxyPortText,
  LOCAL_PROXY_PORT,
  LOCAL_SERVICE_PORTS,
  NODE_NAME,
  type AddedNode,
} from "./add-node";
import { InstallCommand, NodeWaitStatus } from "./install-command";

/** Minecraft's own port, which a node of its own machine starts from. */
const PROXY_PORT = "25565";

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
 *
 * The switch for the panel's own machine (#64) changes the command and the
 * port it starts from, nothing else: the node is marked once it proved to be
 * there. `localPlace` says whether such a node may still be added.
 */
export function AddNetworkNodeDialog({
  networkKey,
  open,
  fixedName,
  localPlace = "taken",
  onClose,
  onAdded,
}: {
  networkKey: string;
  open: boolean;
  fixedName?: string;
  localPlace?: "free" | "taken";
  onClose: (changed: boolean) => void;
  /** A node was added (or got a new command), also when its answer came after the dialog was closed. */
  onAdded?: () => void;
}) {
  const { t } = useLocale();
  const [name, setName] = useState("");
  const [proxyPort, setProxyPort] = useState(PROXY_PORT);
  const [local, setLocal] = useState(false);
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
      setProxyPort(PROXY_PORT);
      setLocal(false);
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

  const portTaken = local ? isLocalProxyPortText(proxyPort) : isProxyPortText(proxyPort);
  const valid = NODE_NAME.test(name) && portTaken;

  /** The port each place starts from, unless the user typed one of their own. */
  const switchLocal = (next: boolean) => {
    setLocal(next);
    const [from, to] = next ? [PROXY_PORT, String(LOCAL_PROXY_PORT)] : [String(LOCAL_PROXY_PORT), PROXY_PORT];
    setProxyPort((port) => (port.trim() === from ? to : port));
  };

  const submit = async (nodeName: string) => {
    const mine = opening.current;
    setBusy(true);
    setError(null);
    const result = await addNetworkNode(networkKey, nodeName, Number(proxyPort.trim()), t, { local });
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
            <div className="space-y-2 rounded-md border border-border px-3 py-2">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="network-node-local">{t("nodes.local.switch")}</Label>
                <Switch
                  id="network-node-local"
                  checked={local}
                  disabled={localPlace === "taken"}
                  aria-describedby="network-node-local-hint"
                  onCheckedChange={switchLocal}
                />
              </div>
              <div id="network-node-local-hint" className="space-y-1 text-xs text-muted-foreground">
                {localPlace === "taken" ? (
                  <p>{t("nodes.local.taken")}</p>
                ) : local ? (
                  <>
                    <p>{t("nodes.local.runIt")}</p>
                    <p>
                      {t("nodes.local.mayUse", { from: LOCAL_SERVICE_PORTS.from, to: LOCAL_SERVICE_PORTS.to })}
                    </p>
                    <p>{t("nodes.local.cannotReach")}</p>
                  </>
                ) : (
                  <p>{t("nodes.local.switchHint")}</p>
                )}
              </div>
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
                {local
                  ? t(portTaken ? "nodes.local.portHint" : "nodes.local.portRule", {
                      from: LOCAL_SERVICE_PORTS.from,
                      to: LOCAL_SERVICE_PORTS.to,
                    })
                  : t(portTaken ? "networks.wizard.proxyPortHint" : "networks.wizard.portRule")}
              </p>
            </div>
            <div className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-sm text-warning">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t(local ? "nodes.local.rootWarning" : "networks.install.rootWarning")}</span>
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
