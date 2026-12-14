import { describe, it, expect } from "vitest";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { routingCodeText } from "@/components/servers/routing-errors";

// One mapping of the routing codes for the pages; each has German and English words.

const CODES = [
  "KEPT_BY_ROUTING",
  "ROUTING_OFF",
  "ROUTING_NEEDS_UPDATE",
  "ROUTE_NAME_INVALID",
  "ROUTE_NAME_TAKEN",
  "ROUTE_NAME_HELD",
  "ROUTE_QUOTA",
  "ROUTES_FULL",
  "ROUTE_CONTAINER_NAME",
  "SERVER_RUNNING",
  "SERVER_MOVING",
  "SERVER_CHANGED",
  "HOST_UNREACHABLE",
];

describe("routingCodeText", () => {
  const de = buildT(getTranslations("de"));
  const en = buildT(getTranslations("en"));

  it.each(CODES)("has a German and an English text for %s", (code) => {
    const german = routingCodeText(de, code);
    const english = routingCodeText(en, code);
    expect(german).toBeTruthy();
    expect(english).toBeTruthy();
    expect(german).not.toContain("servers.routing.errors");
    expect(german).not.toBe(english);
  });

  it("says why a rename at the quota is refused, and the way out: held names count, wait or ask an admin (#94 B-M1)", () => {
    for (const translate of [de, en]) {
      const rename = routingCodeText(translate, "ROUTE_QUOTA", { limit: 20, rename: true })!;
      const other = routingCodeText(translate, "ROUTE_QUOTA", { limit: 20 })!;
      expect(rename).not.toBe(other);
      expect(rename).toContain("20");
      expect(rename).toMatch(/[Aa]dmin/);
      expect(other).toMatch(/[Aa]dmin/);
    }
    expect(routingCodeText(en, "ROUTE_QUOTA", { limit: 3, rename: true })).toContain("A rename keeps the old name held");
    expect(routingCodeText(de, "ROUTE_QUOTA", { limit: 3, rename: true })).toContain("Nach dem Umbenennen bleibt der alte Name");
  });

  it("names the quota and until when a name is held, in both languages (#94)", () => {
    for (const translate of [de, en]) {
      const quota = routingCodeText(translate, "ROUTE_QUOTA", { limit: 20 });
      expect(quota).toContain("20");
      expect(quota).not.toContain("{limit}");
      const held = routingCodeText(translate, "ROUTE_NAME_HELD", { until: "2026-12-15T12:00:00.000Z" });
      expect(held).not.toContain("{until}");
      expect(held).toContain("2026");
    }
    // German speaks to the user as "du", never as "Sie".
    for (const code of ["ROUTE_QUOTA", "ROUTE_NAME_HELD"]) expect(routingCodeText(de, code, { limit: 1 })).not.toMatch(/\b(Sie|Ihr|Ihnen)\b/);
  });

  it("has none for a code it does not know", () => {
    expect(routingCodeText(de, "SOMETHING_ELSE")).toBeNull();
    expect(routingCodeText(de, undefined)).toBeNull();
  });
});
