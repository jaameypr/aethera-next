"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import type { TFunction } from "@/lib/i18n/index";

interface DnsView {
  result: "ok" | "elsewhere" | "unresolved" | "failed";
  name: string;
  ips: string[];
}

/** The text of an API error of the routing pages: its own words for each code, the server's text for the rest. */
export function routingErrorText(
  t: TFunction,
  body: { error?: string; code?: string; count?: number },
  fallback: string,
): string {
  switch (body.code) {
    case "DOMAIN_IDN":
      return t("admin.nodes.routing.idn");
    case "DOMAIN_INVALID":
      return t("admin.nodes.routing.invalid");
    case "DOMAIN_TAKEN":
      return t("admin.nodes.routing.taken");
    case "ROUTING_NEEDS_UPDATE":
      return t("admin.nodes.routing.needsUpdate");
    case "ROUTED_SERVERS":
      return t("admin.nodes.routing.serversRouted", { count: String(body.count ?? 0) });
    case "LOCAL_HOST_OFF":
      return t("admin.routing.localHostOff");
    default:
      return body.error ?? fallback;
  }
}

/** The DNS record a domain needs for an address: A, AAAA, or CNAME for a name. */
function recordOf(domain: string, address: string): string {
  const type = /^\d{1,3}(\.\d{1,3}){3}$/.test(address) ? "A" : address.includes(":") ? "AAAA" : "CNAME";
  return `*.${domain}  ${type}  ${address}`;
}

/**
 * A host's players' domain: the field with its own save, the DNS record to
 * create (from the host's address) and what a look at the DNS says. "local"
 * is the panel's machine.
 */
export function RoutingFields({
  hostId,
  domain,
  address,
  onSaved,
}: {
  hostId: string;
  domain: string | null;
  address: string | null;
  onSaved(domain: string | null, changedAddresses: number): void;
}) {
  const { t } = useLocale();
  const [value, setValue] = useState(domain ?? "");
  const [saved, setSaved] = useState(domain);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dns, setDns] = useState<DnsView | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const lookUp = async (name: string) => {
    try {
      const res = await fetch("/api/admin/routing/dns-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: name, address }),
      });
      if (!res.ok) return;
      const body = (await res.json()) as DnsView;
      if (mounted.current) setDns(body);
    } catch {
      // A hint only.
    }
  };

  // What the saved domain does in the DNS, when the page opens.
  useEffect(() => {
    if (domain) void lookUp(domain);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const typed = value.trim();
  const changed = typed !== (saved ?? "");

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(hostId === "local" ? "/api/admin/routing" : `/api/nodes/${hostId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playersDomain: typed }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        count?: number;
        changedAddresses?: number;
      };
      if (!res.ok) {
        if (mounted.current) setError(routingErrorText(t, body, t("admin.nodes.errors.save")));
        return;
      }
      const count = body.changedAddresses ?? 0;
      if (!mounted.current) return;
      setSaved(typed || null);
      setDns(null);
      if (count > 0) toast.message(t("admin.nodes.routing.addressesChange", { count: String(count) }));
      onSaved(typed || null, count);
      if (typed) void lookUp(typed);
    } catch {
      if (mounted.current) setError(t("admin.nodes.errors.save"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const hint = dns
    ? dns.result === "ok"
      ? t("admin.nodes.routing.dnsOk", { name: dns.name, ips: dns.ips.join(", ") })
      : dns.result === "elsewhere"
        ? t("admin.nodes.routing.dnsElsewhere", { name: dns.name, ips: dns.ips.join(", "), address: address ?? "" })
        : dns.result === "unresolved"
          ? t("admin.nodes.routing.dnsUnresolved", { name: dns.name })
          : t("admin.nodes.routing.dnsFailed")
    : null;
  const inputId = `players-domain-${hostId}`;

  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId}>{t("admin.nodes.routing.label")}</Label>
      <div className="flex gap-2">
        <Input
          id={inputId}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t("admin.nodes.routing.placeholder")}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="button" variant="outline" disabled={busy || !changed} onClick={() => void save()}>
          {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {t("admin.nodes.routing.save")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("admin.nodes.routing.hint")}</p>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {typed && address && (
        <p className="whitespace-pre-wrap break-all text-xs text-muted-foreground">
          {t("admin.nodes.routing.record", { record: recordOf(typed, address) })}
        </p>
      )}
      {typed && hostId !== "local" && <p className="text-xs text-muted-foreground">{t("admin.nodes.routing.range")}</p>}
      {hint && (
        <p data-testid="dns-hint" className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}
