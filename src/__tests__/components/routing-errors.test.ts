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
  "SERVER_STARTING",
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

  it("offers no way out through held names when the project holds none (#116)", () => {
    for (const rename of [false, true]) {
      const en0 = routingCodeText(en, "ROUTE_QUOTA", { limit: 20, held: 0, rename })!;
      const de0 = routingCodeText(de, "ROUTE_QUOTA", { limit: 20, held: 0, rename })!;
      for (const text of [en0, de0]) {
        expect(text).toContain("20");
        expect(text).toMatch(/[Aa]dmin/);
      }
      // None of the ways out through a held name: there is none to take back, wait for or release.
      expect(en0).not.toMatch(/take (one of them|back)|wait until a hold ends|release one/i);
      expect(de0).not.toMatch(/Nimm .* zurück|warte, bis eine Reservierung endet|eine freizugeben/);
      // What is left goes through an admin: raise the limit, or release the hold of a name given up.
      expect(en0).toMatch(/Ask an admin to raise the limit, or, once the project has given up (a|another) name, to release its hold/);
      expect(de0).toMatch(/Bitte einen Admin, die Grenze zu erhöhen oder, sobald das Projekt einen (anderen )?Namen aufgegeben hat, dessen Reservierung aufzuheben/);
      // Giving up a name is no way out by itself: it stays held and counts (#116 review).
      expect(en0).not.toMatch(/free (one|another) of its names|own port|delete it/i);
      expect(de0).not.toMatch(/gib .* frei|eigenen Port|lösche/i);
      expect(de0).not.toMatch(/\b(Sie|Ihr|Ihnen)\b/);
    }
    // A rename still says why it is refused.
    expect(routingCodeText(en, "ROUTE_QUOTA", { limit: 3, held: 0, rename: true })).toContain("A rename keeps the old name held");
  });

  // A hold time of 0: a name given up is not held, so giving one up is the user's own way out (#116 review round 2, M2).
  it("names the user's own way out when no name given up is held at all", () => {
    const enNo = routingCodeText(en, "ROUTE_QUOTA", { limit: 20, held: 0, holds: false })!;
    const deNo = routingCodeText(de, "ROUTE_QUOTA", { limit: 20, held: 0, holds: false })!;
    expect(enNo).toContain(
      "Ask an admin to raise the limit, or give up one of its names (switch a server to its own port, or delete it): its place is free at once.",
    );
    expect(deNo).toContain(
      "Bitte einen Admin, die Grenze zu erhöhen, oder gib einen seiner Namen auf (stelle einen Server auf einen eigenen Port um oder lösche ihn): Sein Platz ist sofort frei.",
    );
    for (const text of [enNo, deNo]) expect(text).toContain("20");
    expect(enNo).not.toMatch(/held|hold/i);
    expect(deNo).not.toMatch(/reserviert|Reservierung/);
    expect(deNo).not.toMatch(/\b(Sie|Ihr|Ihnen)\b/);
    // A hold time above 0, or one not sent along: a name given up stays held.
    for (const holds of [true, undefined]) {
      expect(routingCodeText(en, "ROUTE_QUOTA", { limit: 20, held: 0, holds })).toMatch(/stays held for the project/);
    }
    // Names held from before a hold time of 0 can still be taken back.
    expect(routingCodeText(en, "ROUTE_QUOTA", { limit: 20, held: 2, holds: false })).toMatch(/take one of them back/);
  });

  it("keeps the ways out through held names when the project holds some, or when that is not known", () => {
    for (const held of [2, undefined]) {
      expect(routingCodeText(en, "ROUTE_QUOTA", { limit: 20, held })).toMatch(/take one of them back/);
      expect(routingCodeText(en, "ROUTE_QUOTA", { limit: 20, held, rename: true })).toMatch(/Take back one of its held names/);
    }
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
