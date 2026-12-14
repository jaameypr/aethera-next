"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLocale } from "@/context/locale-context";
import type { TFunction } from "@/lib/i18n/index";
import { routingCodeText } from "@/components/servers/routing-errors";
import { normaliseDomain } from "@/host/rules/routing";

interface DnsView {
  /** "private": the name resolves to an address that is not public, which the panel does not show. */
  result: "ok" | "elsewhere" | "unresolved" | "failed" | "private";
  name: string;
  ips: string[];
  /** Whether the lookup was compared with an address; without one it only says where the name points. */
  compared: boolean;
}

/** Why the panel did not look: too many checks this minute, or a name it does not look up. */
const DNS_REFUSALS: Record<string, string> = {
  DNS_CHECK_LIMIT: "admin.nodes.routing.dnsLimit",
  DOMAIN_INTERNAL: "admin.nodes.routing.dnsInternal",
  ADDRESS_INTERNAL: "admin.nodes.routing.dnsAddressInternal",
};

/** A host name or an IP address players can type (the same rule as the panel's own check). */
const ADDRESS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$|^[0-9a-f:]{2,45}$/i;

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
    case "PORT_IN_USE":
      return t("admin.nodes.routing.portHeld");
    case "LOCAL_HOST_OFF":
      return t("admin.routing.localHostOff");
    default:
      return routingCodeText(t, body.code) ?? body.error ?? fallback;
  }
}

/** The DNS record a domain needs for an address: A, AAAA, or CNAME for a name. */
function recordOf(domain: string, address: string | null, placeholder: string): string {
  if (address === null) return `*.${domain}  A  ${placeholder}`;
  const type = /^\d{1,3}(\.\d{1,3}){3}$/.test(address) ? "A" : address.includes(":") ? "AAAA" : "CNAME";
  return `*.${domain}  ${type}  ${address}`;
}

/**
 * A host's players' domain: the field with its own save, the DNS record to
 * create (from the host's address) and what a look at the DNS says. "local"
 * is the panel's machine, whose public address the panel does not know: the
 * record shows a placeholder, and the admin may type the address, only for the
 * record and the comparison (it is not stored). The browser's own address is
 * never used: the panel can be reached through a proxy or a tunnel.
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
  // The words of a check the panel refused (DNS_REFUSALS), shown instead of an answer.
  const [dnsRefused, setDnsRefused] = useState<string | null>(null);
  // How many servers got a new address by the last save: a line that stays, as a toast would not.
  const [changedCount, setChangedCount] = useState(0);
  // Asked before the save: the domain typed and how many servers it gives a new address. The admin confirms.
  const [question, setQuestion] = useState<{ domain: string; count: number } | null>(null);
  const [typedAddress, setTypedAddress] = useState("");
  const mounted = useRef(true);
  // What the record and the comparison use: the host's address, or the one the admin typed.
  const typedOk = typedAddress.trim() !== "" && ADDRESS.test(typedAddress.trim());
  const compareWith = address ?? (typedOk ? typedAddress.trim().toLowerCase() : null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const lookUp = async (name: string, against: string | null = compareWith) => {
    try {
      const res = await fetch("/api/admin/routing/dns-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: name, address: against }),
      });
      if (!res.ok) {
        const failure = (await res.json().catch(() => ({}))) as { code?: string };
        const key = failure.code ? DNS_REFUSALS[failure.code] : undefined;
        if (mounted.current && key) {
          setDns(null);
          setDnsRefused(t(key));
        }
        return;
      }
      const body = (await res.json()) as Omit<DnsView, "compared">;
      if (mounted.current) {
        setDnsRefused(null);
        setDns({ ...body, compared: against !== null });
      }
    } catch {
      // A hint only.
    }
  };

  // What the saved domain does in the DNS, when the page opens.
  useEffect(() => {
    if (domain) void lookUp(domain);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A typed address is looked at again once the admin stops typing.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    if (address !== null || !saved) return;
    const timer = setTimeout(() => void lookUp(saved, compareWith), 600);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compareWith]);

  const typed = value.trim();
  // The record is shown only for a domain the panel would accept, in the form it would store.
  const recordDomain = normaliseDomain(typed);
  const changed = typed !== (saved ?? "");
  // Only a question about the domain in the field counts: one answered after the admin typed on is dropped.
  const asking = question !== null && question.domain === typed;

  /** Saves the domain: at once when it changes no address, else once the admin confirmed. */
  const store = async (next: string) => {
    setBusy(true);
    setError(null);
    setQuestion(null);
    try {
      const res = await fetch(hostId === "local" ? "/api/admin/routing" : `/api/nodes/${hostId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playersDomain: next }),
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
      setSaved(next || null);
      setDns(null);
      setDnsRefused(null);
      setChangedCount(count);
      if (count > 0) toast.message(t("admin.nodes.routing.addressesChange", { count: String(count) }));
      onSaved(next || null, count);
      if (next) void lookUp(next);
    } catch {
      if (mounted.current) setError(t("admin.nodes.errors.save"));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  /**
   * Asks the panel first what the save would do. Servers that get a new
   * address are told before the save, and the admin confirms; a refusal the
   * save would give is shown at once, and nothing is saved.
   */
  const save = async () => {
    const next = typed;
    setBusy(true);
    setError(null);
    setQuestion(null);
    let count = 0;
    try {
      const res = await fetch("/api/admin/routing/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: hostId, playersDomain: next }),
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
      count = body.changedAddresses ?? 0;
    } catch {
      if (mounted.current) setError(t("admin.nodes.errors.save"));
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (!mounted.current) return;
    if (count > 0) setQuestion({ domain: next, count });
    else await store(next);
  };

  const dnsHint = (): string | null => {
    if (dnsRefused) return dnsRefused;
    if (!dns) return null;
    switch (dns.result) {
      case "private":
        // Where it points is not shown: an address of a private network stays unsaid.
        return t("admin.nodes.routing.dnsPrivate", { name: dns.name });
      case "ok":
        return t(dns.compared ? "admin.nodes.routing.dnsOk" : "admin.nodes.routing.dnsPoints", {
          name: dns.name,
          ips: dns.ips.join(", "),
        });
      case "elsewhere":
        return t("admin.nodes.routing.dnsElsewhere", { name: dns.name, ips: dns.ips.join(", "), address: compareWith ?? "" });
      case "unresolved":
        return t("admin.nodes.routing.dnsUnresolved", { name: dns.name });
      default:
        return t("admin.nodes.routing.dnsFailed");
    }
  };
  const hint = dnsHint();
  const inputId = `players-domain-${hostId}`;

  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId}>{t("admin.nodes.routing.label")}</Label>
      <div className="flex gap-2">
        <Input
          id={inputId}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            // The question was about the domain typed before.
            setQuestion(null);
          }}
          placeholder={t("admin.nodes.routing.placeholder")}
          className="font-mono"
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="button" variant="outline" disabled={busy || !changed || asking} onClick={() => void save()}>
          {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
          {t("admin.nodes.routing.save")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("admin.nodes.routing.hint")}</p>
      {asking && question && (
        <div className="space-y-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2">
          <p className="text-sm text-foreground">
            {t("admin.nodes.routing.confirmChange", { count: String(question.count) })}
          </p>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={() => void store(question.domain)}>
              {t("admin.nodes.routing.confirmSave")}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setQuestion(null)}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {address === null && (
        <div className="space-y-1.5">
          <Label htmlFor={`${inputId}-address`}>{t("admin.nodes.routing.addressLabel")}</Label>
          <Input
            id={`${inputId}-address`}
            value={typedAddress}
            onChange={(e) => setTypedAddress(e.target.value)}
            placeholder="203.0.113.5"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
          <p className="text-xs text-muted-foreground">{t("admin.nodes.routing.addressHint")}</p>
        </div>
      )}
      {recordDomain && (
        <p className="whitespace-pre-wrap break-all text-xs text-muted-foreground">
          {t("admin.nodes.routing.record", {
            record: recordOf(recordDomain, compareWith, t("admin.nodes.routing.recordAddress")),
          })}
        </p>
      )}
      {changedCount > 0 && (
        <p data-testid="addresses-change" className="text-xs text-muted-foreground">
          {t("admin.nodes.routing.addressesChange", { count: String(changedCount) })}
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
