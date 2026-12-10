import "server-only";

import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Whether a domain's names lead where players will connect: resolves a name
 * nobody made (`aethera-check-<8 hex>.<domain>`, so a wildcard is what answers),
 * A and AAAA, and compares with the host's address. A hint for the admin, never
 * a gate.
 */
export interface DnsCheck {
  result: "ok" | "elsewhere" | "unresolved" | "failed";
  name: string;
  ips: string[];
}

const TIMEOUT_MS = 3000;
const NOTHING = new Set(["ENOTFOUND", "ENODATA"]);

async function lookup(resolver: Resolver, name: string): Promise<{ ips: string[]; codes: string[] }> {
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

export async function checkDns(domain: string, expected: string | null): Promise<DnsCheck> {
  const name = `aethera-check-${randomBytes(4).toString("hex")}.${domain}`;
  const resolver = new Resolver({ timeout: TIMEOUT_MS, tries: 1 });
  const { ips, codes } = await lookup(resolver, name);
  if (ips.length === 0) {
    return { result: codes.every((code) => NOTHING.has(code)) ? "unresolved" : "failed", name, ips };
  }
  if (expected === null) return { result: "ok", name, ips };

  // An address given as a host name is resolved to the addresses it stands for.
  let wanted = [expected.toLowerCase()];
  if (isIP(expected) === 0) {
    const host = await lookup(resolver, expected);
    if (host.ips.length === 0) return { result: "failed", name, ips };
    wanted = host.ips.map((ip) => ip.toLowerCase());
  }
  return { result: ips.some((ip) => wanted.includes(ip.toLowerCase())) ? "ok" : "elsewhere", name, ips };
}
