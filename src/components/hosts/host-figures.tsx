"use client";

import { Cpu, HardDrive, MemoryStick, Server } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import { formatBytes } from "@/lib/formatters";
import { cn } from "@/lib/utils";

type Space = { total: number; free: number } | null;

/** What a host has, as it last reported (see NodeCapacity). */
export interface HostCapacityView {
  memory: { total: number; free: number };
  cores: number;
  disk: { data: Space; backup: Space };
}

/** A host's memory, cores and free disk, and how many servers it has. */
export function HostFigures({
  capacity,
  serverCount,
  className,
}: {
  capacity: HostCapacityView | null;
  serverCount?: number;
  className?: string;
}) {
  const { t } = useLocale();
  const space = (s: Space | undefined) =>
    s ? t("servers.hosts.free", { free: formatBytes(s.free, 1), total: formatBytes(s.total, 1) }) : t("servers.hosts.unknown");

  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground", className)}>
      <span className="inline-flex items-center gap-1.5" title={t("servers.hosts.memory")}>
        <MemoryStick className="h-3.5 w-3.5" aria-hidden />
        <span className="sr-only">{t("servers.hosts.memory")}: </span>
        {space(capacity?.memory)}
      </span>
      {capacity && (
        <span className="inline-flex items-center gap-1.5">
          <Cpu className="h-3.5 w-3.5" aria-hidden />
          {t("servers.hosts.cores", { count: capacity.cores })}
        </span>
      )}
      <span className="inline-flex items-center gap-1.5" title={t("servers.hosts.disk")}>
        <HardDrive className="h-3.5 w-3.5" aria-hidden />
        <span className="sr-only">{t("servers.hosts.disk")}: </span>
        {space(capacity?.disk.data)}
      </span>
      {serverCount !== undefined && (
        <span className="inline-flex items-center gap-1.5">
          <Server className="h-3.5 w-3.5" aria-hidden />
          {t("servers.hosts.serverCount", { count: serverCount })}
        </span>
      )}
    </div>
  );
}
