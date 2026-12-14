"use client";

import { ShieldCheck, ShieldOff, ShieldQuestionMark } from "lucide-react";
import { StatusBadge } from "@/components/ui/status-badge";
import { useLocale } from "@/context/locale-context";

/**
 * Whether a host makes its servers' containers hardened
 * (AETHERA_SERVER_HARDENING): the panel's machine by its own setting, a node
 * by what its runner said last. Null: its runner did not say. That it needs
 * an update is said only when its runner's version says so
 * (`runnerNeedsUpdate`); a runner that can say it may just not have answered
 * yet (a new node, or one the panel has not heard since it started).
 */
export function HardeningBadge({
  hardens,
  runnerNeedsUpdate = false,
}: {
  hardens: boolean | null | undefined;
  runnerNeedsUpdate?: boolean;
}) {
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
    <span title={t(runnerNeedsUpdate ? "admin.nodes.hardening.unknownTitle" : "admin.nodes.hardening.notYetTitle")}>
      <StatusBadge variant="default" hideDot>
        <ShieldQuestionMark className="h-3 w-3" aria-hidden />
        {t(runnerNeedsUpdate ? "admin.nodes.hardening.unknown" : "admin.nodes.hardening.notYet")}
      </StatusBadge>
    </span>
  );
}
