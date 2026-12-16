"use client";

import { House } from "lucide-react";
import { StatusBadge } from "@/components/ui/status-badge";
import { useLocale } from "@/context/locale-context";

/** Marks the CloudNet node that runs on the panel's own machine (#64), wherever a node is shown. */
export function LocalNodeBadge({ className }: { className?: string }) {
  const { t } = useLocale();
  return (
    <span title={t("nodes.local.badgeTitle")} className={className}>
      <StatusBadge variant="default" hideDot>
        <House className="h-3 w-3" aria-hidden />
        {t("nodes.local.badge")}
      </StatusBadge>
    </span>
  );
}
