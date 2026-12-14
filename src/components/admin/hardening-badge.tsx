"use client";

import { ShieldCheck, ShieldOff, ShieldQuestionMark } from "lucide-react";
import { StatusBadge } from "@/components/ui/status-badge";
import { useLocale } from "@/context/locale-context";

/**
 * Whether a host makes its servers' containers hardened
 * (AETHERA_SERVER_HARDENING): the panel's machine by its own setting, a node
 * by what its runner said last. Null: its runner did not say (one from before
 * it could), so it needs an update.
 */
export function HardeningBadge({ hardens }: { hardens: boolean | null | undefined }) {
  const { t } = useLocale();
  if (hardens === true) {
    return (
      <span title={t("admin.nodes.hardening.onTitle")}>
        <StatusBadge variant="enabled" hideDot>
          <ShieldCheck className="h-3 w-3" aria-hidden />
          {t("admin.nodes.hardening.on")}
        </StatusBadge>
      </span>
    );
  }
  if (hardens === false) {
    return (
      <span title={t("admin.nodes.hardening.offTitle")}>
        <StatusBadge variant="disabled" hideDot>
          <ShieldOff className="h-3 w-3" aria-hidden />
          {t("admin.nodes.hardening.off")}
        </StatusBadge>
      </span>
    );
  }
  return (
    <span title={t("admin.nodes.hardening.unknownTitle")}>
      <StatusBadge variant="default" hideDot>
        <ShieldQuestionMark className="h-3 w-3" aria-hidden />
        {t("admin.nodes.hardening.unknown")}
      </StatusBadge>
    </span>
  );
}
