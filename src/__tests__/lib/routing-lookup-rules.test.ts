import { describe, it, expect, afterEach, vi } from "vitest";
import os from "node:os";

// The DNS check of a players' domain: which names the panel refuses to look
// up at all (internal ones, IP literals, its own names), and which addresses
// it never shows (anything that is not public).

const rules = await import("@/lib/routing/lookup-rules");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("isPublicAddress", () => {
  it("takes public IPv4 and IPv6 addresses", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "2606:4700:4700::1111", "2a00:1450:4001:82a::200e", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(rules.isPublicAddress(ip), ip).toBe(true);
    }
  });

  it("refuses loopback, private, link-local, CGNAT, multicast, unspecified, reserved and broadcast IPv4", () => {
    for (const ip of [
      "127.0.0.1", "127.255.255.254",          // loopback
      "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.10", // private
      "169.254.169.254",                       // link-local (cloud metadata)
      "100.64.0.1", "100.127.255.255",         // CGNAT 100.64/10
      "224.0.0.1", "239.255.255.250",          // multicast
      "0.0.0.0", "0.1.2.3",                    // unspecified, "this network"
      "240.0.0.1", "255.255.255.255",          // reserved, broadcast
      "192.0.0.8", "198.18.0.1", "198.19.255.255", // protocol assignments, benchmarking
    ]) {
      expect(rules.isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("refuses the documentation ranges, IPv4 and IPv6", () => {
    for (const ip of ["192.0.2.1", "198.51.100.7", "203.0.113.5", "2001:db8::1", "2001:0db8:85a3::8a2e:370:7334", "3fff::1", "3fff:0fff::1"]) {
      expect(rules.isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("refuses loopback, unspecified, ULA, link-local, site-local, multicast and other non-global IPv6", () => {
    for (const ip of [
      "::1", "0:0:0:0:0:0:0:1", "::",          // loopback, unspecified
      "fc00::1", "fd12:3456:789a::1",          // ULA fc00::/7
      "fe80::1", "fe80::1%eth0", "febf::1",    // link-local
      "fec0::1",                               // site-local (deprecated)
      "ff02::1", "ff05::2",                    // multicast
      "100::1",                                // discard-only
      "2001::1", "2001:2::1",                  // IETF protocol assignments (Teredo, benchmarking)
      "::7f00:1", "::10.0.0.1",                // IPv4-compatible
      "4000::1", "e000::1",                    // outside 2000::/3
    ]) {
      expect(rules.isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("refuses the IPv4-mapped, NAT64 and 6to4 forms of a non-public IPv4", () => {
    for (const ip of [
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:10.1.2.3", "0:0:0:0:0:ffff:c0a8:0101",
      "::ffff:169.254.169.254", "::ffff:100.64.0.1", "::ffff:203.0.113.5",
      "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b:1::1",
      "2002:7f00:1::1", "2002:c0a8:101::1",
    ]) {
      expect(rules.isPublicAddress(ip), ip).toBe(false);
    }
  });

  it("refuses what is no address at all", () => {
    for (const ip of ["", "localhost", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "0x7f.0.0.1", "2130706433", "::g", "1::2::3", 7 as unknown as string]) {
      expect(rules.isPublicAddress(ip), String(ip)).toBe(false);
    }
  });
});

describe("internalNameOf", () => {
  it("lets an ordinary public domain through", () => {
    for (const name of ["mc.example.com", "play.example.org", "a.b.c.example.net", "localhost-fans.com", "mylan.de", "corp.example.com"]) {
      expect(rules.internalNameOf(name), name).toBeNull();
    }
  });

  it("refuses localhost and the internal suffixes", () => {
    for (const name of [
      "localhost", "db.localhost", "a.b.localhost",
      "printer.local", "svc.cluster.local",
      "metadata.google.internal", "x.internal",
      "nas.lan", "router.home.arpa", "wiki.intranet", "mail.corp",
      "foo.localdomain", "box.home",
      "Mc.LAN", "mc.lan.",
    ]) {
      expect(rules.internalNameOf(name), name).toBe("internal");
    }
  });

  it("refuses single-label names", () => {
    for (const name of ["mongo", "aethera-app", "router", "com"]) {
      expect(rules.internalNameOf(name), name).toBe("single-label");
    }
  });

  it("refuses IP literals of any form: dotted, short, decimal, octal, hex, IPv6, bracketed", () => {
    for (const name of [
      "127.0.0.1", "10.0.0.1", "127.1", "0177.0.0.1", "0x7f.0.0.1", "127.0.0.0x1", "1.2.3.0X10",
      "2130706433", "0x7f000001", "017700000001",
      "::1", "[::1]", "fe80::1", "::ffff:127.0.0.1", "[::ffff:7f00:1]",
    ]) {
      expect(rules.internalNameOf(name), name).not.toBeNull();
    }
  });

  it("refuses the panel's own host names as they are: its machine's, its public and its internal address", () => {
    vi.spyOn(os, "hostname").mockReturnValue("panel-box.example.net");
    vi.stubEnv("APP_PUBLIC_URL", "https://Panel.Example.com:8443/");
    vi.stubEnv("AETHERA_INTERNAL_URL", "http://aethera-app.example.org:3000");
    for (const name of ["panel-box.example.net", "panel.example.com", "Panel.Example.com.", "aethera-app.example.org"]) {
      expect(rules.internalNameOf(name), name).toBe("panel");
    }
    // A public name of the panel may be the parent of the players' domain: the names under it are others (#94 B-M2).
    for (const name of ["mc.panel.example.com", "aethera-check-ab.mc.panel.example.com", "x.panel-box.example.net", "example.com", "mc.example.com", "example.net"]) {
      expect(rules.internalNameOf(name), name).toBeNull();
    }
  });

  it("refuses every name under the panel's Docker network and its container names (#94 S-I1)", () => {
    vi.spyOn(os, "hostname").mockReturnValue("3f2a1b0c9d8e");
    vi.stubEnv("AETHERA_INTERNAL_URL", "http://aethera-app:3000");
    for (const name of ["aethera-mongo.aethera-net", "app.aethera-net", "aethera-app.aethera-net", "x.aethera-app", "x.3f2a1b0c9d8e"]) {
      expect(rules.internalNameOf(name), name).toBe("panel");
    }
    // More network names, comma-separated: each one and what is under it, and
    // aethera-net all the same, which the shipped compose files create (#116).
    vi.stubEnv("AETHERA_NETWORK", "panel-net, extra-net");
    for (const name of ["mongo.panel-net", "box.extra-net", "mongo.aethera-net"]) {
      expect(rules.internalNameOf(name), name).toBe("panel");
    }
    expect(rules.internalNameOf("aethera-net.example.com")).toBeNull();
  });

  it.each(["", " ", ",", "aethera-net", "other-net"])("counts aethera-net among the panel's networks with AETHERA_NETWORK=%j (#116)", (value) => {
    vi.stubEnv("AETHERA_NETWORK", value);
    expect(rules.panelInternalZones()).toContain("aethera-net");
    expect(rules.panelInternalZones()).not.toContain("");
    expect(rules.internalNameOf("aethera-mongo.aethera-net")).toBe("panel");
  });

  it("refuses what is no name", () => {
    for (const name of ["", " ", "a..b", 5 as unknown as string]) {
      expect(rules.internalNameOf(name), String(name)).not.toBeNull();
    }
  });
});
