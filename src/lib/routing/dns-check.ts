import "server-only";

import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { assertLookupAllowed, isPublicAddress } from "./lookup-rules";

/**
 * Whether a domain's names lead where players will connect: resolves a name
 * nobody made (`aethera-check-<8 hex>.<domain>`, so a wildcard is what answers),
 * A and AAAA, and compares with the host's address. A hint for the admin, never
 * a gate.
 *
 * The panel's resolver answers for the panel's own network too, so a name of
 * that network is refused before any lookup (lookup-rules), and an answer
 * that holds an address that is not public says only that ("private"), with
 * no address. What a name resolves to is kept for a minute (DNS_CACHE_TTL_MS),
 * for at most DNS_CACHE_MAX names.
 */
export interface DnsCheck {
  result: "ok" | "elsewhere" | "unresolved" | "failed" | "private";
  name: string;
  /** Public addresses only; none for "private". */
  ips: string[];
}

const TIMEOUT_MS = 3000;
const NOTHING = new Set(["ENOTFOUND", "ENODATA"]);

export const DNS_CACHE_TTL_MS = 60_000;
export const DNS_CACHE_MAX = 256;

interface Lookup {
  ips: string[];
  codes: string[];
}

interface Cached extends Lookup {
  /** The name asked for a domain (its wildcard); the name itself for an address. */
  name: string;
  at: number;
}

const cacheState = globalThis as typeof globalThis & { __aetheraDnsChecks?: Map<string, Cached> };
const cache = (): Map<string, Cached> => (cacheState.__aetheraDnsChecks ??= new Map());

/** Forgets every answer kept (tests). */
export function forgetDnsChecks(): void {
  cache().clear();
}

async function lookup(resolver: Resolver, name: string): Promise<Lookup> {
  const timer = { id: undefined as NodeJS.Timeout | undefined };
  const timeout = new Promise<never>((_, reject) => {
    timer.id = setTimeout(() => reject(Object.assign(new Error("Timed out"), { code: "ETIMEOUT" })), TIMEOUT_MS);
  });
  try {
    const answers = await Promise.race([
      Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)]),
      timeout,
    ]);
    const ips: string[] = [];
    const codes: string[] = [];
    for (const answer of answers) {
      if (answer.status === "fulfilled") ips.push(...answer.value);
      else codes.push(String((answer.reason as { code?: unknown })?.code ?? "EFAILED"));
    }
    return { ips, codes };
  } catch (err) {
    return { ips: [], codes: [String((err as { code?: unknown })?.code ?? "EFAILED")] };
  } finally {
    clearTimeout(timer.id);
  }
}

/** The answer kept for `key` while it is fresh, else a new lookup of `name` (kept, the oldest going past DNS_CACHE_MAX). */
async function cachedLookup(key: string, name: () => string, resolver: () => Resolver): Promise<Cached> {
  const now = Date.now();
  const store = cache();
  const kept = store.get(key);
  if (kept && now - kept.at < DNS_CACHE_TTL_MS) return kept;
  store.delete(key);
  const asked = name();
  const fresh: Cached = { ...(await lookup(resolver(), asked)), name: asked, at: now };
  for (const [k, v] of store) {
    if (now - v.at >= DNS_CACHE_TTL_MS) store.delete(k);
  }
  while (store.size >= DNS_CACHE_MAX) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  store.set(key, fresh);
  return fresh;
}

export async function checkDns(domain: string, expected: string | null): Promise<DnsCheck> {
  assertLookupAllowed(domain, expected);
  let made: Resolver | null = null;
  const resolver = () => (made ??= new Resolver({ timeout: TIMEOUT_MS, tries: 1 }));

  const { name, ips, codes } = await cachedLookup(
    `domain:${domain}`,
    () => `aethera-check-${randomBytes(4).toString("hex")}.${domain}`,
    resolver,
  );
  if (ips.length === 0) {
    return { result: codes.every((code) => NOTHING.has(code)) ? "unresolved" : "failed", name, ips: [] };
  }
  // Nothing of a name that leads into a private network is shown, nor compared.
  if (!ips.every(isPublicAddress)) return { result: "private", name, ips: [] };
  if (expected === null) return { result: "ok", name, ips: [...ips] };

  // An address given as a host name is resolved to the addresses it stands for.
  let wanted = [expected.toLowerCase()];
  if (isIP(expected) === 0) {
    const host = await cachedLookup(`address:${expected.toLowerCase()}`, () => expected, resolver);
    // A name that leads into a private network answers as one that does not
    // resolve: the answer must not tell whether such a name exists (#94 S-I1).
    if (host.ips.length === 0 || !host.ips.every(isPublicAddress)) return { result: "failed", name, ips: [...ips] };
    wanted = host.ips.map((ip) => ip.toLowerCase());
  }
  return { result: ips.some((ip) => wanted.includes(ip.toLowerCase())) ? "ok" : "elsewhere", name, ips: [...ips] };
}
