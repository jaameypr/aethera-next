"use client";

import { useEffect, useState, type MutableRefObject } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { useLocale } from "@/context/locale-context";
import { checkRouteNameAction } from "@/app/(app)/actions/servers";
import type { HostChoice } from "@/components/hosts/host-picker";
import { normaliseRouteName, routeHostname } from "@/host/rules/routing";

export type ConnectionMode = "name" | "port";

/** What the user chose, or null for the default: by name wherever the host can route it. */
export type ConnectionChoiceState = ConnectionMode | null;

/**
 * A port the create page names as taken: its number, with "/UDP" for one
 * over UDP (the same number over TCP is another port).
 */
export function portLabel(port: number, protocol: "tcp" | "udp"): string {
  return protocol === "udp" ? `${port}/UDP` : String(port);
}

/** Whether a server made here may be reached by name: not a blueprint's, on a host that routes. */
export function canRouteByName(host: HostChoice | undefined, blueprint: boolean): boolean {
  return !blueprint && host?.routing === "on" && !!host.playersDomain;
}

/** How players will connect: by name when chosen or by default and possible, else an own port. */
export function connectionMode(
  host: HostChoice | undefined,
  blueprint: boolean,
  chosen: ConnectionChoiceState,
): ConnectionMode {
  return canRouteByName(host, blueprint) && chosen !== "port" ? "name" : "port";
}

/** The address a routed server gets on the host, or null where it cannot be routed. */
export function routedAddress(host: HostChoice | undefined, name: string): string | null {
  const label = normaliseRouteName(name);
  return label && host?.playersDomain ? routeHostname(label, host.playersDomain) : null;
}

export type NameStatus = "idle" | "checking" | "free" | "taken" | "invalid";

/**
 * The name in a routed server's address, checked on the host 500 ms after the
 * last key (as the port is), with the address players will use. `current` is
 * the name the server has now: it is not "taken" by itself. With `serverId`
 * (a server's settings) the panel checks the server's own host, for whoever
 * may change its settings; without it, `hostId` (the wizard, the move dialog).
 */
export function RouteNameField({
  id,
  projectKey,
  hostId,
  serverId,
  name,
  onNameChange,
  address,
  current,
  disabled,
  statusRef,
  onStatusChange,
}: {
  id: string;
  projectKey: string;
  hostId: string | undefined;
  /** The server whose name this is (its settings): the check is asked for it, not for a host. */
  serverId?: string;
  name: string;
  onNameChange: (name: string) => void;
  address: string | null;
  current?: string;
  disabled?: boolean;
  /** Holds what the check found, so a wizard can stay on its step while the name is taken or invalid. */
  statusRef?: MutableRefObject<NameStatus>;
  /** Told what the check found, for a page that shows it. Must stay the same function. */
  onStatusChange?: (status: NameStatus) => void;
}) {
  const { t } = useLocale();
  const [status, setStatus] = useState<NameStatus>("idle");

  useEffect(() => {
    // `statusRef` is a ref, not state: the wizard reads it when Next is pressed, and a render of the wizard from
    // here is not needed. It is written together with the state, not after the render: in between, Next went on
    // past a name the page already showed as taken.
    const show = (next: NameStatus) => {
      if (statusRef) statusRef.current = next;
      setStatus(next);
      onStatusChange?.(next);
    };
    if (!hostId) {
      show("idle");
      return;
    }
    const label = normaliseRouteName(name);
    if (label === null) {
      show("invalid");
      return;
    }
    if (label === current) {
      show("idle");
      return;
    }
    let live = true;
    show("checking");
    const timer = setTimeout(() => {
      checkRouteNameAction(serverId ? { projectKey, name, serverId } : { projectKey, name, host: hostId })
        .then((free) => live && show(free ? "free" : "taken"))
        .catch(() => live && show("idle"));
    }, 500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [hostId, serverId, name, projectKey, current, statusRef, onStatusChange]);

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t("servers.wizard.routing.nameLabel")}</Label>
      <div className="relative">
        <Input
          id={id}
          value={name}
          disabled={disabled}
          onChange={(e) => onNameChange(e.target.value)}
          className={cn(
            "pr-8 font-mono transition-colors",
            status === "free" && "border-brand",
            (status === "taken" || status === "invalid") && "border-destructive",
          )}
        />
        {status === "checking" && (
          <Loader2 className="absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" />
        )}
        {status === "free" && <CheckCircle2 className="absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-brand" />}
        {(status === "taken" || status === "invalid") && (
          <AlertCircle className="absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-destructive" />
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("servers.wizard.routing.nameHint")}</p>
      {address && <p className="text-xs font-mono">{t("servers.hosts.address", { address })}</p>}
      {status === "taken" && <p className="text-xs text-destructive">{t("servers.wizard.routing.taken")}</p>}
      {status === "invalid" && <p className="text-xs text-destructive">{t("servers.wizard.routing.invalid")}</p>}
    </div>
  );
}

/**
 * "How players connect": by name (an address under the host's players' domain,
 * with the name checked while typing) or an own port. The wizard keeps the
 * choice and the name; it shows its port field when `mode` is "port".
 */
export function ConnectionChoice({
  projectKey,
  host,
  blueprint,
  mode,
  onModeChange,
  name,
  onNameChange,
  nameStatusRef,
}: {
  projectKey: string;
  host: HostChoice | undefined;
  /** A blueprint's server is made by claiming it: it gets its own port. */
  blueprint: boolean;
  mode: ConnectionMode;
  onModeChange: (mode: ConnectionMode) => void;
  name: string;
  onNameChange: (name: string) => void;
  nameStatusRef?: MutableRefObject<NameStatus>;
}) {
  const { t } = useLocale();
  const byName = mode === "name";

  if (blueprint || !host) return null;

  if (!canRouteByName(host, false)) {
    return (
      <p className="text-xs text-muted-foreground">
        {t(host.routing === "needs-update" ? "servers.wizard.routing.needsUpdate" : "servers.wizard.routing.noDomain")}
      </p>
    );
  }

  const options: { value: ConnectionMode; label: string; hint: string }[] = [
    {
      value: "name",
      label: t("servers.wizard.routing.byName"),
      hint: t("servers.wizard.routing.byNameHint", { example: `survival.${host.playersDomain}` }),
    },
    {
      value: "port",
      label: t("servers.wizard.routing.ownPort"),
      hint: t("servers.wizard.routing.ownPortHint"),
    },
  ];
  const address = routedAddress(host, name);

  return (
    <div className="space-y-3">
      <Label>{t("servers.wizard.routing.title")}</Label>
      <div role="radiogroup" aria-label={t("servers.wizard.routing.title")} className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={mode === option.value}
            onClick={() => onModeChange(option.value)}
            className={cn(
              "rounded-lg border p-3 text-left transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              mode === option.value ? "border-brand bg-brand-muted" : "border-border hover:bg-muted/40",
            )}
          >
            <span className="block text-sm font-medium">{option.label}</span>
            <span className="block text-xs text-muted-foreground">{option.hint}</span>
          </button>
        ))}
      </div>

      {!byName && <p className="text-xs text-muted-foreground">{t("servers.settings.routing.routerOwnsPort")}</p>}

      {byName && (
        <RouteNameField
          id="w-route-name"
          projectKey={projectKey}
          hostId={host.id}
          name={name}
          onNameChange={onNameChange}
          address={address}
          statusRef={nameStatusRef}
        />
      )}
    </div>
  );
}

/** Whether the check has found the name unusable: a wizard does not go on with it. */
export function nameRefused(status: NameStatus | undefined): boolean {
  return status === "taken" || status === "invalid";
}
