import os from "node:os";
import { isIP } from "node:net";
import { HttpError } from "@/lib/api/errors";

/**
 * What the DNS check of a players' domain may look up and show (issue #94).
 * The panel's resolver also answers for the panel's own network: a name of
 * that network is never looked up, and an address that is not public is
 * never shown.
 */

/** Suffixes of names that only a private network answers for (RFC 6761, 6762, 8375 and common use). */
const INTERNAL_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "lan",
  "home.arpa",
  "intranet",
  "corp",
  "localdomain",
  "home",
  "private",
  "arpa",
  "test",
  "invalid",
  "onion",
];

/**
 * A last label the URL standard reads as a number (decimal, or hex with
 * 0x): the whole name is then an IPv4 address in one of its many forms
 * (`127.1`, `0177.0.0.1`, `127.0.0.0x1`).
 */
const NUMERIC_LABEL = /^(?:0x[0-9a-f]*|[0-9]+)$/i;

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

export type InternalName = "invalid" | "ip" | "single-label" | "internal" | "panel";

function hostOfUrl(value: string | undefined): string | null {
  if (!value || !value.trim()) return null;
  try {
    return new URL(value.trim()).hostname.replace(/^\[|\]$/g, "") || null;
  } catch {
    return null;
  }
}

function plain(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

function unique(names: (string | null | undefined)[]): string[] {
  return [...new Set(names.filter((n): n is string => typeof n === "string" && n.trim() !== "").map(plain))].filter(Boolean);
}

/**
 * The host names the panel knows itself by: its machine's, its public
 * address's and its internal address's. Refused as they are, not the names
 * under them: a public one may be the parent of the players' domain.
 */
export function panelOwnNames(): string[] {
  return unique([
    os.hostname(),
    hostOfUrl(process.env.APP_PUBLIC_URL),
    hostOfUrl(process.env.AETHERA_INTERNAL_URL) ?? "aethera-app",
  ]);
}

/** The network the shipped compose files put the panel in. */
const PANEL_NETWORK = "aethera-net";

/**
 * The names only the panel's own network answers for, with every name under
 * them: its Docker networks (aethera-net always, and those AETHERA_NETWORK
 * adds, comma-separated; Docker's DNS answers `<container>.<network>`) and
 * its own names of one label (container names).
 */
export function panelInternalZones(): string[] {
  const more = (process.env.AETHERA_NETWORK ?? "").split(/[\s,]+/);
  return unique([PANEL_NETWORK, ...more, ...panelOwnNames().filter((name) => !name.includes("."))]);
}

/**
 * Why the panel must not look `name` up, or null for a name it may: an IP
 * literal of any form, a single label (a container's or a machine's name in
 * the panel's network), a name under a suffix only private networks answer
 * for, one of the panel's own names, or a name under its network
 * (panelInternalZones).
 */
export function internalNameOf(name: unknown): InternalName | null {
  if (typeof name !== "string") return "invalid";
  const text = plain(name);
  if (!text) return "invalid";
  if (isIP(text) !== 0 || isIP(text.replace(/^\[|\]$/g, "")) !== 0 || text.includes(":")) return "ip";
  const labels = text.split(".");
  if (labels.some((label) => !LABEL.test(label))) return "invalid";
  if (NUMERIC_LABEL.test(labels[labels.length - 1])) return "ip";
  if (INTERNAL_SUFFIXES.some((suffix) => text === suffix || text.endsWith(`.${suffix}`))) return "internal";
  if (labels.length < 2) return "single-label";
  if (panelOwnNames().includes(text)) return "panel";
  if (panelInternalZones().some((zone) => text === zone || text.endsWith(`.${zone}`))) return "panel";
  return null;
}

export const DOMAIN_INTERNAL = "DOMAIN_INTERNAL";
export const ADDRESS_INTERNAL = "ADDRESS_INTERNAL";

/**
 * Refuses (400) a check that would make the panel look up a name of its own
 * network: the domain (DOMAIN_INTERNAL), or the address to compare with when
 * it is a name (ADDRESS_INTERNAL; an IP address is compared, not looked up).
 * Before any lookup.
 */
export function assertLookupAllowed(domain: string, address: string | null): void {
  if (internalNameOf(domain) !== null) {
    throw new HttpError(
      400,
      "The panel does not look up an IP address, a name of a private network or one of its own names",
      DOMAIN_INTERNAL,
    );
  }
  if (address !== null && isIP(address) === 0 && internalNameOf(address) !== null) {
    throw new HttpError(
      400,
      "The address is a name of a private network or one of the panel's own: the panel does not look it up",
      ADDRESS_INTERNAL,
    );
  }
}

// ---------------------------------------------------------------------------
// Public addresses
// ---------------------------------------------------------------------------

/** IPv4 ranges that are not public: [first address, prefix]. */
const V4_NOT_PUBLIC: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8], // "this network", unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared address space (CGNAT)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation (TEST-NET-1)
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation (TEST-NET-2)
  ["203.0.113.0", 24], // documentation (TEST-NET-3)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and the broadcast address
];

/** Strict dotted decimal, as a resolver answers: four numbers 0 to 255, no leading zeros. */
function parseV4(text: string): number | null {
  const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(text);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

const V4_RANGES = V4_NOT_PUBLIC.map(([base, prefix]) => {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { base: (parseV4(base)! & mask) >>> 0, mask };
});

function isPublicV4(value: number): boolean {
  return !V4_RANGES.some(({ base, mask }) => ((value & mask) >>> 0) === base);
}

/** The eight 16-bit groups of an IPv6 address (a zone is dropped), or null. */
function parseV6(input: string): number[] | null {
  let text = input.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  if (isIP(text) !== 6) return null;
  let tail: number[] = [];
  // An IPv4 address as its last 32 bits.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const v4 = parseV4(dotted[2]);
    if (v4 === null) return null;
    tail = [v4 >>> 16, v4 & 0xffff];
    text = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s === "" ? [] : s.split(":").map((g) => parseInt(g, 16)));
  const head = part(halves[0]);
  const rest = halves.length === 2 ? part(halves[1]) : [];
  const groups = halves.length === 2
    ? [...head, ...new Array(8 - head.length - rest.length - tail.length).fill(0), ...rest, ...tail]
    : [...head, ...tail];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

function v4Of(high: number, low: number): number {
  return ((high << 16) | low) >>> 0;
}

function isPublicV6(g: number[]): boolean {
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // IPv4-mapped (::ffff:a.b.c.d) and the well-known NAT64 prefix (64:ff9b::/96): the IPv4 address decides.
  if (zero(0, 5) && g[5] === 0xffff) return isPublicV4(v4Of(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPublicV4(v4Of(g[6], g[7]));
  // Global unicast is 2000::/3; everything else (::, ::1, IPv4-compatible, 64:ff9b:1::/48,
  // 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8, the reserved rest) is not public.
  if ((g[0] & 0xe000) !== 0x2000) return false;
  // 6to4 (2002::/16): the IPv4 address it carries decides.
  if (g[0] === 0x2002) return isPublicV4(v4Of(g[1], g[2]));
  // IETF protocol assignments 2001::/23 (Teredo, benchmarking, ORCHID), documentation 2001:db8::/32 and 3fff::/20.
  if (g[0] === 0x2001 && g[1] < 0x200) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  if (g[0] === 0x3fff && g[1] < 0x1000) return false;
  return true;
}

/**
 * Whether an address the resolver answered is public: neither loopback,
 * private, link-local, CGNAT, unique-local, multicast, unspecified nor
 * reserved, no documentation or benchmarking range, and no IPv4-mapped,
 * NAT64 or 6to4 form of one. Anything that is no address is not public.
 */
export function isPublicAddress(ip: unknown): boolean {
  if (typeof ip !== "string") return false;
  const v4 = parseV4(ip);
  if (v4 !== null) return isPublicV4(v4);
  const v6 = parseV6(ip);
  return v6 !== null && isPublicV6(v6);
}
