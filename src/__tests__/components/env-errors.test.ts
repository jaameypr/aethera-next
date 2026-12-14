import { describe, it, expect } from "vitest";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { envCodeText } from "@/components/servers/env-errors";

// The refusals of a server's env, in the user's language: for an env editor,
// which maps the API's codes with this. Each names the keys it refused.

describe("envCodeText", () => {
  const de = buildT(getTranslations("de"));
  const en = buildT(getTranslations("en"));

  it.each(["ENV_KEY_INVALID", "ENV_KEY_RESERVED"])(
    "has a German and an English text for %s, which names the refused keys",
    (code) => {
      const body = { code, keys: ["LD_PRELOAD", "PATH"] };
      const german = envCodeText(de, body);
      const english = envCodeText(en, body);
      expect(german).toContain("LD_PRELOAD, PATH");
      expect(english).toContain("LD_PRELOAD, PATH");
      expect(german).not.toContain("servers.env.errors");
      expect(german).not.toBe(english);
    },
  );

  it("has none for a code it does not know", () => {
    expect(envCodeText(de, { code: "SOMETHING_ELSE", keys: ["X"] })).toBeNull();
    expect(envCodeText(de, {})).toBeNull();
  });
});
