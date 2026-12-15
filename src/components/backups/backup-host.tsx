"use client";

import { toast } from "sonner";
import { HardDrive, Server, WifiOff } from "lucide-react";
import { useLocale } from "@/context/locale-context";
import type { TFunction } from "@/lib/i18n";
import { backupReason } from "./backup-reason";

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

/** How often a page asks how a download it started ended: soon at first, then less often. */
export const downloadFollow = { firstMs: 2_000, maxMs: 15_000 };

/**
 * Downloads a backup's archive. The browser shows nothing of a refusal (from
 * a node, a download may have to wait for another to finish): asked first,
 * and told why not. Nor does the page see a download break off, as one does
 * whose archive is not the one that was made: it names the download with a
 * ticket and asks the panel how it ended, and says so when it failed.
 */
export async function downloadBackup(backupId: string, filename: string, t: TFunction): Promise<void> {
  const url = `/api/backups/${backupId}/download`;
  try {
    const res = await fetch(`${url}?check=1`);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      toast.error(typeof body?.error === "string" ? backupReason(body.error, t) : t("servers.backups.downloadFailed"));
      return;
    }
  } catch {
    toast.error(t("servers.backups.downloadFailed"));
    return;
  }
  const ticket = newTicket();
  const a = document.createElement("a");
  a.href = `${url}?ticket=${ticket}`;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  await followDownload(url, ticket, t);
}

/** A random ticket in a UUID's form: crypto.randomUUID needs a secure page (HTTPS), getRandomValues does not. */
function newTicket(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Asks how the download under `ticket` ended until it has: says it when it
 * failed. One the panel does not know (the browser did not start it, the
 * user cancelled it, the panel restarted) is let go after a few asks.
 */
async function followDownload(url: string, ticket: string, t: TFunction): Promise<void> {
  let wait = downloadFollow.firstMs;
  let unknown = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, downloadFollow.maxMs);
    let outcome: { state?: unknown; error?: unknown } | null = null;
    try {
      const res = await fetch(`${url}?outcome=${ticket}`, { cache: "no-store" });
      if (res.ok) outcome = (await res.json()) as { state?: unknown; error?: unknown };
    } catch {
      // Asked again.
    }
    if (outcome?.state === "done") return;
    if (outcome?.state === "failed") {
      const reason = typeof outcome.error === "string" ? backupReason(outcome.error, t) : t("servers.backups.downloadBrokeOff");
      toast.error(t("servers.backups.downloadBroken", { reason }), { duration: 30_000 });
      return;
    }
    if (outcome?.state === "running") unknown = 0;
    else if (++unknown >= 5) return;
  }
}
