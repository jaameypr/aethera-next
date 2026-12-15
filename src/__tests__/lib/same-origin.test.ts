import { describe, it, expect } from "vitest";
import { isForeignWrite } from "@/lib/auth/same-origin";

// Whether a request that may change something came from another site's page.
// The session cookie is sent from a sibling subdomain and from another port
// of the panel's machine too, so it says nothing about that.

interface Case {
  what: string;
  method?: string;
  site?: string;
  origin?: string;
  host?: string;
  forwarded?: string;
}

const PANEL = "panel.example.com";

function foreign({ method = "POST", site, origin, host, forwarded }: Case): boolean {
  const headers = new Headers();
  if (site !== undefined) headers.set("sec-fetch-site", site);
  if (origin !== undefined) headers.set("origin", origin);
  if (host !== undefined) headers.set("host", host);
  if (forwarded !== undefined) headers.set("x-forwarded-host", forwarded);
  return isForeignWrite(method, headers);
}

function table(expected: boolean, cases: Case[]) {
  it.each(cases.map((c) => [c.what, c] as const))("%s", (_what, c) => {
    expect(foreign(c)).toBe(expected);
  });
}

describe("a read passes wherever it comes from", () => {
  table(false, [
    { what: "GET", method: "GET", site: "cross-site", origin: "https://evil.example", host: PANEL },
    { what: "HEAD", method: "HEAD", site: "same-site", host: PANEL },
    { what: "OPTIONS", method: "OPTIONS", site: "cross-site", origin: "null", host: PANEL },
  ]);
});

describe("every other method is looked at", () => {
  table(
    true,
    // "get" is no method a server knows as GET: not a read.
    ["POST", "PUT", "PATCH", "DELETE", "TRACE", "PROPFIND", "get"].map((method) => ({
      what: method,
      method,
      site: "cross-site",
      host: PANEL,
    })),
  );
});

describe("with Sec-Fetch-Site, it decides alone", () => {
  describe("passes", () => {
    table(false, [
      { what: "same-origin", site: "same-origin", origin: `https://${PANEL}`, host: PANEL },
      { what: "none (the user, not a page)", site: "none", host: PANEL },
      // The browser knows better than a proxy that passes on another host.
      { what: "same-origin behind a proxy that hides the host", site: "same-origin", origin: `https://${PANEL}`, host: "app:3000" },
    ]);
  });
  describe("is refused", () => {
    table(true, [
      { what: "same-site (a sibling subdomain)", site: "same-site", origin: "https://map.example.com", host: PANEL },
      { what: "cross-site", site: "cross-site", origin: "https://evil.example", host: PANEL },
      { what: "same-site without an Origin", site: "same-site", host: PANEL },
      { what: "same-site, whatever the Origin says", site: "same-site", origin: `https://${PANEL}`, host: PANEL },
      { what: "several values", site: "same-origin, cross-site", origin: `https://${PANEL}`, host: PANEL },
      { what: "the same value twice", site: "same-origin, same-origin", host: PANEL },
      { what: "upper case, which no browser sends", site: "Same-Origin", host: PANEL },
      { what: "a value not known", site: "same-machine", host: PANEL },
      { what: "an empty value", site: "", host: PANEL },
    ]);
  });
});

describe("without it, Origin must name the panel's own host", () => {
  describe("passes", () => {
    table(false, [
      { what: "Host", origin: `https://${PANEL}`, host: PANEL },
      { what: "a port", origin: "http://192.168.1.5:3000", host: "192.168.1.5:3000" },
      { what: "X-Forwarded-Host before Host", origin: `https://${PANEL}`, host: "app:3000", forwarded: PANEL },
      { what: "the first of several in X-Forwarded-Host", origin: `https://${PANEL}`, host: "app:3000", forwarded: `${PANEL}, inner.lan` },
      { what: "Host when X-Forwarded-Host is empty", origin: `https://${PANEL}`, host: PANEL, forwarded: "" },
      { what: "an IPv6 address", origin: "http://[fd00::5]:3000", host: "[fd00::5]:3000" },
      { what: "an IPv6 address without a port", origin: "http://[::1]", host: "[::1]" },
      { what: "an IPv6 address written out by a proxy", origin: "http://[::1]:3000", host: "app", forwarded: "[0:0:0:0:0:0:0:1]:3000" },
      { what: "upper case in Host", origin: `https://${PANEL}`, host: "Panel.Example.COM" },
      { what: "upper case in Origin", origin: "HTTPS://Panel.Example.COM", host: PANEL },
      { what: "https' own port, named by a proxy", origin: `https://${PANEL}`, host: "app:3000", forwarded: `${PANEL}:443` },
      { what: "http's own port, named by a proxy", origin: "http://panel.lan", host: "panel.lan:80" },
      { what: "a trailing dot on both sides", origin: "http://panel.lan.", host: "panel.lan." },
    ]);
  });
  describe("is refused", () => {
    table(true, [
      { what: "a sibling subdomain", origin: "https://map.example.com", host: PANEL },
      { what: "a subdomain of the panel's", origin: `https://x.${PANEL}`, host: PANEL },
      { what: "a name that begins as the panel's", origin: `https://${PANEL}.evil.example`, host: PANEL },
      { what: "a name that ends as the panel's", origin: `https://evil${PANEL}`, host: PANEL },
      { what: "another port of the same machine", origin: "http://192.168.1.5:8100", host: "192.168.1.5:3000" },
      { what: "no port, where the panel has one", origin: "http://192.168.1.5", host: "192.168.1.5:3000" },
      { what: "the other scheme's port", origin: "http://panel.lan", host: "panel.lan:443" },
      { what: "another IPv6 address", origin: "http://[fd00::6]:3000", host: "[fd00::5]:3000" },
      { what: "Host, where X-Forwarded-Host names another", origin: "http://app:3000", host: "app:3000", forwarded: PANEL },
      { what: "the second of several in X-Forwarded-Host", origin: "https://inner.lan", host: "app:3000", forwarded: `${PANEL}, inner.lan` },
      { what: "a trailing dot on one side", origin: `https://${PANEL}.`, host: PANEL },
      { what: "Origin null (a sandboxed frame, a page without a referrer)", origin: "null", host: PANEL },
      { what: "Origin null, to a host named null", origin: "null", host: "null" },
      { what: "an empty Origin", origin: "", host: PANEL },
      { what: "several Origins", origin: `https://${PANEL}, https://evil.example`, host: PANEL },
      { what: "an extension's Origin", origin: `chrome-extension://${PANEL}`, host: PANEL },
      { what: "an Origin with a user name", origin: `https://evil.example@${PANEL}`, host: PANEL },
      { what: "an Origin with a path", origin: `https://${PANEL}/x`, host: PANEL },
      { what: "an Origin that is no address", origin: "https://[::1", host: PANEL },
      { what: "a Host that is more than a host", origin: `https://${PANEL}`, host: `evil.example@${PANEL}` },
      { what: "no host to compare with", origin: `https://${PANEL}` },
    ]);
  });
});

describe("with neither header it is no browser", () => {
  table(false, [
    { what: "a module's callback, curl", host: "aethera-app:3000" },
    { what: "without a host either" },
  ]);
});
