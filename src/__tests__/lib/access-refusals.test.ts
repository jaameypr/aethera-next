import { describe, it, expect } from "vitest";
import { ACCESS_REFUSAL_CODES, accessRefusalText } from "@/lib/access-refusals";
import { AccessRefusalError, accessRefusalOf, errorResponse } from "@/lib/api/errors";
import { buildT, getTranslations } from "@/lib/i18n/index";

// A refusal comes as a code, over an action or the API, and the page says it
// in its user's words, with what it names: which entry is none, how many are
// too many.

describe("the words of a refusal", () => {
  it.each(["en", "de"] as const)("are there for every code (%s), with nothing left open", (locale) => {
    const t = buildT(getTranslations(locale));
    for (const refusal of ACCESS_REFUSAL_CODES) {
      const text = accessRefusalText(t, { refusal, limit: 7, entry: "project.x" });
      expect(text, refusal).not.toContain("accessRefusals");
      expect(text, refusal).not.toMatch(/[{}]/);
    }
    expect(accessRefusalText(t, { refusal: "INVALID_PERMISSION", entry: "project.x" })).toContain("project.x");
    expect(accessRefusalText(t, { refusal: "TOO_MANY_PERMISSIONS", limit: 1000 })).toContain("1000");
  });

  it("carry what they name to the page and over the API", async () => {
    const error = new AccessRefusalError(400, "Invalid permission: x", "INVALID_PERMISSION", { entry: "x" });
    expect(accessRefusalOf(error)).toEqual({ refusal: "INVALID_PERMISSION", entry: "x" });
    const response = errorResponse(error);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid permission: x", code: "INVALID_PERMISSION", entry: "x" });
  });
});
