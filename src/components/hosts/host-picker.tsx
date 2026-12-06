"use client";

import { useEffect, useState } from "react";
import { Server, ServerCog } from "lucide-react";
import { listHostsAction } from "@/app/(app)/actions/servers";
import { StatusBadge } from "@/components/ui/status-badge";
import { useLocale } from "@/context/locale-context";
import { cn } from "@/lib/utils";
import type { HostChoice } from "@/lib/nodes/node.service";
import { HostFigures } from "./host-figures";

export type { HostChoice };

export const LOCAL_HOST = "local";

/**
 * The hosts a server of the project may be placed on, for its owner and
 * admins (others get null: they claim blueprints, which name their host).
 */
export function useProjectHosts(projectKey: string, enabled: boolean): HostChoice[] | null {
  const [hosts, setHosts] = useState<HostChoice[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    listHostsAction({ projectKey })
      .then((list) => current && setHosts(list))
      .catch(() => current && setHosts(null));
    return () => {
      current = false;
    };
  }, [projectKey, enabled]);
  return hosts;
}

/**
 * Choosing where a server runs: this machine or a node, with what each has.
 * A node that is offline cannot be chosen (unless `allowOffline`: a blueprint
 * names a host for a server made later), nor any node when `localOnly`.
 */
export function HostPicker({
  hosts,
  value,
  onChange,
  localOnly = false,
  allowOffline = false,
}: {
  hosts: HostChoice[];
  value: string;
  onChange: (hostId: string) => void;
  localOnly?: boolean;
  allowOffline?: boolean;
}) {
  const { t } = useLocale();
  return (
    <div className="space-y-2">
      <div role="radiogroup" aria-label={t("servers.hosts.title")} className="grid gap-2">
        {hosts.map((host) => {
          const isLocal = host.id === LOCAL_HOST;
          const usable = isLocal || ((host.online || allowOffline) && !localOnly);
          const selected = value === host.id;
          const Icon = isLocal ? Server : ServerCog;
          return (
            <button
              key={host.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!usable}
              data-testid="host-choice"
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
      {localOnly && <p className="text-xs text-muted-foreground">{t("servers.hosts.onlyLocal")}</p>}
    </div>
  );
}
