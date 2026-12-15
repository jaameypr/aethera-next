"use client";

import { useLocale } from "@/context/locale-context";
import type { FirewallState } from "@/host/types";

/** Open ports the line names at most; the rest are counted. */
export const FIREWALL_SHOWN_MAX = 12;

/** The ports the firewall lets in, as "<port>/<proto>": SSH first, then the list, each once. */
export function openPorts(state: FirewallState): string[] {
  const open = new Set<string>();
  for (const port of state.sshPorts) open.add(`${port}/tcp`);
  for (const { port, proto } of state.ports) open.add(`${port}/${proto}`);
  return [...open];
}

/** A node's firewall in one line: on with its open ports, or off; the sync's last error below it, as text. */
export function FirewallLine({ state }: { state: FirewallState }) {
  const { t } = useLocale();
  const open = openPorts(state);
  let line: string;
  if (!state.on) line = t("admin.nodes.firewall.off");
  else if (open.length > FIREWALL_SHOWN_MAX) {
    line = t("admin.nodes.firewall.onMore", {
      ports: open.slice(0, FIREWALL_SHOWN_MAX).join(", "),
      count: open.length - FIREWALL_SHOWN_MAX,
    });
  } else line = t("admin.nodes.firewall.on", { ports: open.join(", ") });

  return (
    <div className="text-xs text-muted-foreground" data-testid="firewall-state">
      <p>{line}</p>
      {state.error && <p>{t("admin.nodes.firewall.failed", { error: state.error })}</p>}
    </div>
  );
}
