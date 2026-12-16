"use client";

import { ShieldAlert } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import type { ClusterNodeView } from "@/lib/networks/cluster-types";
import { clusterPortsOf, panelFirewallCommands } from "@/lib/networks/panel-machine-firewall";
import { NodeCommand } from "./node-commands";

/**
 * Before nodes are connected of which one is on the panel's own machine
 * (#64): what that means for this machine, and what its owner's firewall has
 * to let in. Nothing for a cluster without such a node.
 */
export function PanelMachineNote({ nodes }: { nodes: readonly ClusterNodeView[] }) {
  const { t } = useLocale();
  const here = nodes.find((node) => node.local);
  if (!here?.local) return null;
  const hosts = nodes.flatMap((node) => (node.id !== here.id && node.endpoint ? [node.endpoint.host] : []));
  return (
    <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-3 text-sm" data-testid="panel-machine-note">
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{t("nodes.local.cluster.title", { node: here.name })}</p>
          <p>{t("nodes.local.cluster.risk")}</p>
          <p className="text-muted-foreground">{t("nodes.local.cluster.stays")}</p>
        </div>
      </div>
      {!here.endpoint && <p className="text-destructive">{t("nodes.local.cluster.address", { node: here.name })}</p>}
      <p className="text-muted-foreground">{t("nodes.local.cluster.firewall")}</p>
      <NodeCommand
        label={t("nodes.local.cluster.ufw")}
        command={panelFirewallCommands(hosts, here.local.servicePorts).join("\n")}
      />
      <p className="text-xs text-muted-foreground">
        {t("nodes.local.cluster.otherFirewall", { ports: clusterPortsOf(here.local.servicePorts).replace(":", "-").replace(",", ", ") })}
      </p>
    </div>
  );
}
