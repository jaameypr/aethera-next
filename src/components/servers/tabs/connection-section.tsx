"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useLocale } from "@/context/locale-context";
import type { TFunction } from "@/lib/i18n";
import { RouteNameField } from "@/components/servers/connection-choice";
import { routingCodeText } from "@/components/servers/routing-errors";
import { defaultRouteName } from "@/lib/routing/names";
import { normaliseRouteName, routeHostname } from "@/host/rules/routing";

export interface ConnectionServer {
  id: string;
  identifier: string;
  status: string;
  port: number;
  route: { name: string; proxy?: string; why?: string } | null;
  serverType: string;
}

export interface ConnectionHost {
  /** "local" or the node's id. */
  id: string;
  /** The node's name; empty for the panel's machine. */
  name: string;
  address: string | null;
  playersDomain: string | null;
  routing: "on" | "off" | "needs-update";
}

/**
 * The route as the page was rendered, with what the live status says of the
 * players' addresses: another start (a version or type change, a scheduled
 * restart) may have changed it since.
 */
export function liveRoute(
  route: ConnectionServer["route"] | undefined,
  live: { routeProxy?: { proxy?: string; why?: string } },
): ConnectionServer["route"] {
  if (!route) return null;
  return live.routeProxy ? { name: route.name, proxy: live.routeProxy.proxy, why: live.routeProxy.why } : route;
}

/** The own-port field starts at the port after the router's, which is the usual one to pick. */
const DEFAULT_OWN_PORT = "25566";

/** Types whose software can take the PROXY protocol, and packs (their loader is not known here). */
const PROXY_TYPES = ["paper", "fabric", "neoforge", "modrinth", "curseforge"];

function typeLabel(type: string): string {
  return type ? type.charAt(0).toUpperCase() + type.slice(1) : "Vanilla";
}

/** What players' addresses do on this server: from the running container, or what the next start does. */
function addressesLine(t: TFunction, server: ConnectionServer): string | null {
  const route = server.route;
  if (!route) return null;
  const why = (reason: string | undefined): string => {
    switch (reason) {
      case "loader":
        return t("servers.settings.routing.whyLoader", { type: typeLabel(server.serverType) });
      case "version":
        return t("servers.settings.routing.whyVersion");
      case "no-mod":
        return t("servers.settings.routing.whyNoMod");
      case "modrinth-away":
        return t("servers.settings.routing.whyModrinthAway");
      default:
        return "";
    }
  };

  // What the container has: read from the kind of the start, only while it runs.
  if (server.status === "running") {
    if (!route.proxy) return null;
    if (route.proxy !== "none") return t("servers.settings.routing.addressesReal");
    return [t("servers.settings.routing.addressesRouter"), why(route.why)].filter(Boolean).join(" ");
  }

  // Stopped: what the next start does.
  if (server.status !== "stopped" && server.status !== "error") return null;
  if (PROXY_TYPES.includes(server.serverType.toLowerCase())) return t("servers.settings.routing.nextStartTries");
  const line = [t("servers.settings.routing.addressesRouter"), why("loader")].join(" ");
  return t("servers.settings.routing.nextStart", { line });
}

/**
 * "Connection": the address players use, and the switch between a name and
 * an own port (only while the server is stopped). A routed server can be
 * renamed at any time.
 */
export function ConnectionSection({
  projectKey,
  server,
  host,
}: {
  projectKey: string;
  server: ConnectionServer;
  host: ConnectionHost;
}) {
  const { t } = useLocale();
  const router = useRouter();
  const routed = !!server.route;
  const canRoute = host.routing === "on" && !!host.playersDomain;
  const [name, setName] = useState(server.route?.name ?? defaultRouteName(server.identifier));
  const [port, setPort] = useState(DEFAULT_OWN_PORT);
  const [busy, setBusy] = useState(false);

  if (!routed && !canRoute) return null;

  const stopped = server.status === "stopped" || server.status === "error";
  const nameAddress = (label: string) => (host.playersDomain ? routeHostname(label, host.playersDomain) : label);
  // A host without an address (the panel's machine, or a node none was set for): its port, in words.
  const portAddress = (value: number) =>
    host.address
      ? `${host.address}:${value}`
      : host.id === "local" || !host.name
        ? t("servers.settings.routing.portHere", { port: String(value) })
        : t("servers.settings.routing.portOn", { port: String(value), host: host.name });

  const label = normaliseRouteName(name);
  const typedAddress = label ? nameAddress(label) : null;
  const currentAddress = routed ? nameAddress(server.route!.name) : portAddress(server.port);
  const renaming = routed && !!label && label !== server.route!.name;
  const portNumber = /^\d+$/.test(port.trim()) ? Number(port.trim()) : NaN;
  // 25565 is the router's on a host that routes: the field does not take it.
  const portValid =
    Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535 && !(host.routing === "on" && portNumber === 25565);
  const line = addressesLine(t, server);

  async function send(body: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await fetch(`/api/servers/${server.id}/routing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const failure = (await res.json().catch(() => ({}))) as { error?: string; code?: string; limit?: number; until?: string; rename?: boolean };
        throw new Error(routingCodeText(t, failure.code, failure) ?? failure.error ?? t("servers.settings.saveFailed"));
      }
      toast.success(t("servers.settings.routing.saved"));
      setPort(DEFAULT_OWN_PORT);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("servers.settings.saveFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("servers.settings.routing.title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {routed && (
          <p className="text-sm">
            {t("servers.settings.routing.connect", { address: currentAddress })}
          </p>
        )}
        {/* The panel adds the PROXY mod itself; a listing file given to the image is not read by the panel. */}
        {routed && <p className="text-xs text-muted-foreground">{t("servers.settings.routing.modListHint")}</p>}

        {/* The name: a routed server can be renamed in any state; an own-port one picks its first. */}
        {(routed || stopped) && (
          <RouteNameField
            id="s-route-name"
            projectKey={projectKey}
            hostId={host.id}
            serverId={server.id}
            name={name}
            onNameChange={setName}
            address={typedAddress}
            current={server.route?.name}
          />
        )}

        {renaming && typedAddress && (
          <p className="text-sm text-muted-foreground">
            {t("servers.settings.routing.renamed", { old: currentAddress, address: typedAddress })}
          </p>
        )}
        {renaming && (
          <Button type="button" size="sm" disabled={busy} onClick={() => send({ mode: "routed", name })}>
            {t("servers.settings.routing.saveName")}
          </Button>
        )}

        {line && <p className="text-sm text-muted-foreground">{line}</p>}

        {/* The switch, both ways, only while the server is stopped. */}
        {!stopped ? (
          <p className="text-sm text-muted-foreground">{t("servers.settings.routing.stopToSwitch")}</p>
        ) : routed ? (
          <div className="space-y-2">
            <div className="space-y-1">
              <Label htmlFor="s-route-port">{t("servers.settings.port")}</Label>
              <Input
                id="s-route-port"
                type="number"
                inputMode="numeric"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
              {host.routing === "on" && (
                <p className="text-xs text-muted-foreground">{t("servers.settings.routing.routerOwnsPort")}</p>
              )}
            </div>
            {portValid && (
              <p className="text-sm text-muted-foreground">
                {t("servers.settings.routing.fromNextStart", {
                  address: portAddress(portNumber),
                  old: currentAddress,
                })}
              </p>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !portValid}
              onClick={() => send({ mode: "port", port: portNumber })}
            >
              {t("servers.settings.routing.switchToPort")}
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            {typedAddress && (
              <p className="text-sm text-muted-foreground">
                {t("servers.settings.routing.fromNextStart", { address: typedAddress, old: currentAddress })}
              </p>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !label}
              onClick={() => send({ mode: "routed", name })}
            >
              {t("servers.settings.routing.switchToName")}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
