"use client";

import { Server, ServerCog } from "lucide-react";
import { StatusBadge } from "@/components/ui/status-badge";
import { HostFigures, type HostCapacityView } from "@/components/hosts/host-figures";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import { LOCAL_HOST } from "./move-text";

/** A host a server can go to: this machine or a node, with what it has. */
export interface TargetHost {
  /** "local" or a node's id. */
  id: string;
  /** The node's name; null for the panel's own machine. */
  name: string | null;
  online: boolean;
  address?: string | null;
  capacity: HostCapacityView | null;
}

/**
 * Choosing where servers go, as the server wizard chooses where a server
 * runs: each host with its memory and free disk. One that is offline is
 * shown but cannot be chosen.
 */
export function TargetHosts({
  hosts,
  value,
  onChange,
  label,
  disabled = false,
}: {
  hosts: TargetHost[];
  value: string | null;
  onChange: (hostId: string) => void;
  label: string;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  return (
    <div role="radiogroup" aria-label={label} className="grid gap-2">
      {hosts.map((host) => {
        const isLocal = host.id === LOCAL_HOST;
        const usable = !disabled && (isLocal || host.online);
        const selected = value === host.id;
        const Icon = isLocal ? Server : ServerCog;
        return (
          <button
            key={host.id}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={!usable}
            data-testid="target-host"
            onClick={() => onChange(host.id)}
            className={cn(
              "flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected ? "border-brand bg-brand-muted/40" : "border-border hover:border-brand/50",
              !usable && "cursor-not-allowed opacity-50 hover:border-border",
            )}
          >
            <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", selected ? "text-brand" : "text-muted-foreground")} />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{isLocal ? t("servers.hosts.local") : host.name}</span>
                {isLocal ? (
                  <span className="text-xs text-muted-foreground">{t("servers.hosts.localHint")}</span>
                ) : (
                  <StatusBadge variant={host.online ? "running" : "disabled"}>
                    {host.online ? t("servers.hosts.online") : t("servers.hosts.offline")}
                  </StatusBadge>
                )}
              </div>
              {host.address && (
                <p className="font-mono text-xs text-muted-foreground">
                  {t("servers.hosts.address", { address: host.address })}
                </p>
              )}
              <HostFigures capacity={host.capacity} />
            </div>
          </button>
        );
      })}
    </div>
  );
}
