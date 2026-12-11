import { describe, it, expect } from "vitest";
import {
  normaliseRouteName,
  normaliseDomain,
  isIdn,
  domainsOverlap,
  routeHostname,
  routeNetworkName,
  parseRoutingSubnet,
  projectSubnet,
  DOMAIN_MAX,
} from "@/host/rules/routing";

describe("routing rules", () => {
  it("takes a DNS label as a name", () => {
    expect(normaliseRouteName(" Survival ")).toBe("survival");
    for (const ok of ["a", "survival-1", "a".repeat(63)]) expect(normaliseRouteName(ok)).toBe(ok);
    for (const bad of ["", "-a", "a-", "a_b", "a.b", "a".repeat(64)]) expect(normaliseRouteName(bad)).toBeNull();
    expect(normaliseRouteName(5)).toBeNull();
  });

  it("refuses a name with two dashes as its third and fourth character (xn--, a look-alike in punycode)", () => {
    for (const bad of ["xn--80ak6aa92e", "XN--80AK6AA92E", "ab--cd"]) expect(normaliseRouteName(bad)).toBeNull();
    for (const ok of ["a--b", "abc--d", "survival--1"]) expect(normaliseRouteName(ok)).toBe(ok);
    // A domain may be entered in its xn-- form.
    expect(normaliseDomain("xn--bcher-kva.de")).toBe("xn--bcher-kva.de");
  });

  it("normalises a domain and refuses what is none", () => {
    expect(normaliseDomain("Node1.MC.Example.com. ")).toBe("node1.mc.example.com");
    const long = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(60)}.de`; // 191
    for (const bad of ["com", "1.2.3.4", "a..b", "example.123", "bücher.de", long]) {
      expect(normaliseDomain(bad)).toBeNull();
    }
    expect(isIdn("bücher.de")).toBe(true);
    expect(isIdn("example.de")).toBe(false);
  });

  it("allows a domain of 189 characters and refuses 190", () => {
    const ok = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(58)}.de`; // 63+1+63+1+58+3 = 189
    expect(ok.length).toBe(DOMAIN_MAX);
    expect(normaliseDomain(ok)).toBe(ok);
    const tooLong = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(59)}.de`; // 190
    expect(tooLong.length).toBe(DOMAIN_MAX + 1);
    expect(normaliseDomain(tooLong)).toBeNull();
  });

  it("says when two domains overlap", () => {
    expect(domainsOverlap("mc.example.com", "node1.mc.example.com")).toBe(true);
    expect(domainsOverlap("node1.mc.example.com", "mc.example.com")).toBe(true);
    expect(domainsOverlap("mc.example.com", "mc.example.com")).toBe(true);
    expect(domainsOverlap("mc.example.com", "xmc.example.com")).toBe(false);
  });

  it("makes hostnames and network names", () => {
    expect(routeHostname("survival", "node1.test")).toBe("survival.node1.test");
    expect(routeNetworkName("p1")).toBe("aethera-route-p1");
  });

  it("hands out the /24s of the range", () => {
    const range = parseRoutingSubnet(undefined);
    expect(projectSubnet(range, 0)).toEqual({
      subnet: "10.213.0.0/24",
      gateway: "10.213.0.1",
      ipRange: "10.213.0.128/25",
      router: "10.213.0.2",
    });
    expect(projectSubnet(range, 255)!.subnet).toBe("10.213.255.0/24");
    expect(projectSubnet(range, 256)).toBeNull();
    expect(projectSubnet(range, -1)).toBeNull();
    expect(projectSubnet(parseRoutingSubnet("10.50.4.0/22"), 4)).toBeNull();
    expect(projectSubnet(parseRoutingSubnet("10.50.4.0/22"), 3)!.subnet).toBe("10.50.7.0/24");
    for (const bad of ["10.0.0.0/8", "10.213.0.0/23", "10.213.5.0/16", "nonsense", "300.1.0.0/16"]) {
      expect(() => parseRoutingSubnet(bad)).toThrow(/AETHERA_ROUTING_SUBNET is not an IPv4 range from \/16 to \/22/);
    }
  });
});
