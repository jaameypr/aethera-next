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

  it("has none for a code it does not know", () => {
    expect(routingCodeText(de, "SOMETHING_ELSE")).toBeNull();
    expect(routingCodeText(de, undefined)).toBeNull();
  });
});
