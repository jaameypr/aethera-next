"use client";

import { toast } from "sonner";
import { HardDrive, Server, WifiOff } from "lucide-react";
import { useLocale } from "@/context/locale-context";

/** The node a backup is on, as the lists give it; none for the panel's machine. */
export interface BackupNode {
  name: string;
  /** Whether its archive can be reached now. */
  reachable: boolean;
  /** Revoked: its archive stays on that machine, only the record can go. */
  removed: boolean;
}

/** Whether actions on a backup's archive must wait: its node is away or removed. */
export function nodeHolds(node: BackupNode | null | undefined): boolean {
  return !!node && !node.reachable;
}

/** Where a backup lies: "This machine" or "Node <name>". */
export function BackupHostLabel({ node }: { node: BackupNode | null | undefined }) {
  const { t } = useLocale();
  const Icon = node ? Server : HardDrive;
  return (
    <span className="inline-flex items-center gap-1">
      <Icon className="h-3 w-3" aria-hidden />
      <span>{node ? t("servers.hosts.onNode", { name: node.name }) : t("servers.hosts.local")}</span>
    </span>
  );
}

/** Why a backup's actions are held back, while they are. */
export function BackupNodeNote({ node }: { node: BackupNode | null | undefined }) {
  const { t } = useLocale();
  if (!node || node.reachable) return null;
  return (
    <p className="mt-0.5 flex items-center gap-1 text-xs text-warning">
      <WifiOff className="h-3 w-3 shrink-0" aria-hidden />
      {node.removed
        ? t("servers.backups.nodeRemoved", { name: node.name })
        : t("servers.backups.nodeAway", { name: node.name })}
    </p>
  );
}

/**
 * Downloads a backup's archive. The browser shows nothing of a refusal (from
 * a node, a download may have to wait for another to finish): asked first,
 * and told why not.
 */
export async function downloadBackup(
  backupId: string,
  filename: string,
  failed: string,
): Promise<void> {
  const url = `/api/backups/${backupId}/download`;
  try {
    const res = await fetch(`${url}?check=1`);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      toast.error(typeof body?.error === "string" ? body.error : failed);
      return;
    }
  } catch {
    toast.error(failed);
    return;
  }
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}
