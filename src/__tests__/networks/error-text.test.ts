import { CLUSTER_CODES } from "@/lib/networks/cluster-types";
import { describe, it, expect } from "vitest";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { KNOWN_NETWORK_CODES, networkErrorText } from "@/components/networks/error-text";

// Every refusal code a network page can meet has a text in both languages;
// anything else is the caller's generic text, never a raw code.

const CODES = [
  "NETWORK_FULL", "WAITING_OTHER_NETWORK", "NODE_ENROLLED", "NODE_BEING_ADDED", "WAITING_OTHER_ROLE",
  "NETWORK_KEY_TAKEN", "MEMBER_CHANGED", "NETWORK_CHANGED", "BAD_KEY", "BAD_NAME", "BAD_DESCRIPTION",
  // Why a network's state cannot be read (#58).
  "NO_NODE", "HOST_UNREACHABLE", "CLOUDNET_UNREACHABLE", "CLOUDNET_ANSWER", "REST_AUTH_FAILED", "RUNNER_TOO_OLD",
  "TOO_LARGE", "TIMEOUT", "FAILED",
  // Why a change of a network's cluster does not go on (#63).
  ...CLUSTER_CODES,
];

describe("the text of a network refusal", () => {
  it.each(["en", "de"] as const)("has a %s text for each code, which is not the code", (locale) => {
    const t = buildT(getTranslations(locale));
    for (const code of [...CODES, ...KNOWN_NETWORK_CODES]) {
      const text = networkErrorText({ code, error: "English API text" }, t, "generic");
      expect(text, code).not.toBe("generic");
      expect(text, code).not.toBe("English API text");
      expect(text, code).not.toContain(code);
      expect(text, code).not.toMatch(/^network\w*\./);
    }
  });

  it("uses the setup reason's text, and the fallback for anything unknown", () => {
    const t = buildT(getTranslations("en"));
    expect(networkErrorText({ reason: "not-https" }, t, "generic")).toBe("The panel's address is not https.");
    expect(networkErrorText({ code: "SOMETHING_NEW", error: "x" }, t, "generic")).toBe("generic");
    expect(networkErrorText({ code: "constructor" }, t, "generic")).toBe("generic");
    expect(networkErrorText(null, t, "generic")).toBe("generic");
  });
});
