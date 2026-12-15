import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// The DNS check of a players' domain, with the resolver stubbed: it never
// looks up an internal name, never shows an address that is not public, and
// answers a domain from its cache for a minute.

const dns = vi.hoisted(() => ({
  /** By name: A and AAAA answers, or an error code. */
  answers: {} as Record<string, { a?: string[]; aaaa?: string[]; code?: string }>,
  /** Answers for any name not in `answers`. */
  any: { a: [] as string[], aaaa: [] as string[], code: undefined as string | undefined },
  asked: [] as string[],
}));

vi.mock("node:dns/promises", () => {
  class Resolver {
    constructor(_options?: unknown) {}
    private async answer(name: string, family: "A" | "AAAA"): Promise<string[]> {
      dns.asked.push(`${family} ${name}`);
      const exact = dns.answers[name];
      const wildcard = /^aethera-check-[0-9a-f]{8}\./.test(name) ? dns.answers[name.replace(/^[^.]+/, "*")] : undefined;
      const hit = exact ?? wildcard ?? dns.any;
      if (hit.code) throw Object.assign(new Error(hit.code), { code: hit.code });
      return (family === "A" ? hit.a : hit.aaaa) ?? [];
    }
    resolve4(name: string) {
      return this.answer(name, "A");
    }
    resolve6(name: string) {
      return this.answer(name, "AAAA");
    }
  }
  return { Resolver, default: { Resolver } };
});

const { checkDns, forgetDnsChecks, DNS_CACHE_MAX } = await import("@/lib/routing/dns-check");

async function refusal(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    return error as { statusCode: number; code?: string; message: string };
  }
  throw new Error("It was not refused");
}

beforeEach(() => {
  dns.answers = {};
  dns.any = { a: [], aaaa: [], code: undefined };
  dns.asked = [];
  forgetDnsChecks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a name the panel does not look up", () => {
  it("answers an address that resolves to a non-public address exactly as one that does not resolve (#94 S-I1)", async () => {
    dns.answers["*.mc.example.com"] = { a: ["8.8.8.8"] };
    dns.answers["db.example.com"] = { a: ["172.18.0.2"] };
    dns.answers["v6.example.com"] = { aaaa: ["fd00::5"] };
    dns.answers["mixed.example.com"] = { a: ["8.8.8.8", "10.0.0.7"] };
    dns.answers["nothere.example.com"] = { code: "ENOTFOUND" };
    const unknown = await checkDns("mc.example.com", "nothere.example.com");
    expect(unknown).toMatchObject({ result: "failed", ips: ["8.8.8.8"] });
    for (const address of ["db.example.com", "v6.example.com", "mixed.example.com"]) {
      forgetDnsChecks();
      const answer = await checkDns("mc.example.com", address);
      // The same body, but for the random name it was asked under.
      expect({ ...answer, name: "" }, address).toEqual({ ...unknown, name: "" });
      expect(JSON.stringify(answer)).not.toMatch(/172\.18|fd00|10\.0\.0/);
    }
  });

  it("refuses an internal domain (400 DOMAIN_INTERNAL) before any lookup", async () => {
    for (const domain of ["db.localhost", "svc.cluster.local", "metadata.google.internal", "nas.lan", "router.home.arpa", "wiki.intranet", "mail.corp", "mongo", "127.0.0.1", "127.0.0.0x1", "[::1]"]) {
      const refused = await refusal(checkDns(domain, null));
      expect(refused, domain).toMatchObject({ statusCode: 400, code: "DOMAIN_INTERNAL" });
    }
    expect(dns.asked).toEqual([]);
  });

  it("refuses an address that is an internal name (400 ADDRESS_INTERNAL) before any lookup, and compares an IP literal without one", async () => {
    dns.answers["*.mc.example.com"] = { a: ["8.8.8.8"] };
    for (const address of ["localhost", "aethera-app", "nas.lan", "box.internal", "1.2.3"]) {
      const refused = await refusal(checkDns("mc.example.com", address));
      expect(refused, address).toMatchObject({ statusCode: 400, code: "ADDRESS_INTERNAL" });
    }
    expect(dns.asked).toEqual([]);

    expect(await checkDns("mc.example.com", "8.8.8.8")).toMatchObject({ result: "ok", ips: ["8.8.8.8"] });
    // Only the domain's name was asked: an IP is compared as it is.
    expect(dns.asked.every((q) => /aethera-check-/.test(q))).toBe(true);
  });
});

describe("what the check shows", () => {
  it("tells ok, elsewhere, unresolved and failed apart for public addresses", async () => {
    dns.answers["*.mc.example.com"] = { a: ["8.8.8.8"], aaaa: ["2606:4700:4700::1111"] };
    dns.answers["play.example.org"] = { a: ["8.8.8.8"] };
    const ok = await checkDns("mc.example.com", "8.8.8.8");
    expect(ok).toMatchObject({ result: "ok", ips: ["8.8.8.8", "2606:4700:4700::1111"] });
    expect(ok.name).toMatch(/^aethera-check-[0-9a-f]{8}\.mc\.example\.com$/);
    expect(await checkDns("mc.example.com", "play.example.org")).toMatchObject({ result: "ok" });
    expect(await checkDns("mc.example.com", "1.1.1.1")).toMatchObject({ result: "elsewhere", ips: ["8.8.8.8", "2606:4700:4700::1111"] });
    expect(await checkDns("mc.example.com", null)).toMatchObject({ result: "ok" });

    dns.answers["*.gone.example.com"] = { code: "ENOTFOUND" };
    expect(await checkDns("gone.example.com", null)).toMatchObject({ result: "unresolved", ips: [] });
    dns.answers["*.broken.example.com"] = { code: "ESERVFAIL" };
    expect(await checkDns("broken.example.com", null)).toMatchObject({ result: "failed", ips: [] });
  });

  it("says only 'non-public' for each class of address that is not public, and never shows it", async () => {
    const classes: Record<string, { a?: string[]; aaaa?: string[] }> = {
      loopback: { a: ["127.0.0.1"] },
      private10: { a: ["10.1.2.3"] },
      private172: { a: ["172.20.0.5"] },
      private192: { a: ["192.168.0.10"] },
      linklocal: { a: ["169.254.169.254"] },
      cgnat: { a: ["100.64.12.1"] },
      multicast: { a: ["224.0.0.251"] },
      unspecified: { a: ["0.0.0.0"] },
      documentation: { a: ["203.0.113.5"] },
      loopback6: { aaaa: ["::1"] },
      ula: { aaaa: ["fd00::5"] },
      linklocal6: { aaaa: ["fe80::1"] },
      multicast6: { aaaa: ["ff02::fb"] },
      unspecified6: { aaaa: ["::"] },
      mapped: { aaaa: ["::ffff:10.0.0.1"] },
      mappedhex: { aaaa: ["::ffff:7f00:1"] },
      documentation6: { aaaa: ["2001:db8::1"] },
      // One public address among them hides nothing: the answer is still only "non-public".
      mixed: { a: ["8.8.8.8", "10.0.0.1"], aaaa: ["2606:4700:4700::1111"] },
    };
    for (const [label, answer] of Object.entries(classes)) {
      dns.answers[`*.${label}.example.com`] = answer;
      const shown = await checkDns(`${label}.example.com`, "8.8.8.8");
      expect(shown, label).toMatchObject({ result: "private", ips: [] });
      const text = JSON.stringify(shown);
      for (const ip of [...(answer.a ?? []), ...(answer.aaaa ?? [])]) expect(text, label).not.toContain(ip);
    }
  });

  it("does not compare with an address whose name resolves only to non-public addresses, and shows none of them", async () => {
    dns.answers["*.mc.example.com"] = { a: ["8.8.8.8"] };
    dns.answers["inside.example.org"] = { a: ["10.0.0.7"] };
    const shown = await checkDns("mc.example.com", "inside.example.org");
    // As for a name that does not resolve (#94 S-I1).
    expect(shown).toMatchObject({ result: "failed", ips: ["8.8.8.8"] });
    expect(JSON.stringify(shown)).not.toContain("10.0.0.7");
  });
});

describe("the cache", () => {
  it("answers a domain from the cache for 60 seconds, then looks again", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T12:00:00Z"), toFake: ["Date"] });
    dns.answers["*.mc.example.com"] = { a: ["8.8.8.8"] };
    const first = await checkDns("mc.example.com", null);
    const asked = dns.asked.length;
    expect(asked).toBeGreaterThan(0);

    dns.answers["*.mc.example.com"] = { a: ["1.1.1.1"] };
    vi.setSystemTime(new Date("2026-12-14T12:00:59Z"));
    const again = await checkDns("mc.example.com", "8.8.8.8");
    expect(dns.asked.length).toBe(asked);
    expect(again).toMatchObject({ result: "ok", name: first.name, ips: ["8.8.8.8"] });

    vi.setSystemTime(new Date("2026-12-14T12:01:01Z"));
    const later = await checkDns("mc.example.com", null);
    expect(dns.asked.length).toBeGreaterThan(asked);
    expect(later.ips).toEqual(["1.1.1.1"]);
  });

  it("keeps at most DNS_CACHE_MAX domains", async () => {
    dns.any = { a: ["8.8.8.8"], aaaa: [], code: undefined };
    for (let i = 0; i <= DNS_CACHE_MAX; i += 1) await checkDns(`d${i}.example.com`, null);
    const asked = dns.asked.length;
    // The newest are still there; the oldest went.
    await checkDns(`d${DNS_CACHE_MAX}.example.com`, null);
    expect(dns.asked.length).toBe(asked);
    await checkDns("d0.example.com", null);
    expect(dns.asked.length).toBeGreaterThan(asked);
  });
});
