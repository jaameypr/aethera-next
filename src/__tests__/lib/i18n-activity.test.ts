import { describe, it, expect } from "vitest";
import { en } from "@/lib/i18n/locales/en";
import { PROJECT_LOG_ACTIONS } from "@/lib/db/models/project-log";

describe("en i18n activity block", () => {
  it("has a label for every PROJECT_LOG_ACTION", () => {
    for (const action of PROJECT_LOG_ACTIONS) {
      expect(en.activity.actions[action as keyof typeof en.activity.actions]).toBeTypeOf("string");
    }
  });

  it("has the feed and bell UI strings", () => {
    expect(en.activity.feed.title).toBeTypeOf("string");
    expect(en.activity.feed.empty).toBeTypeOf("string");
    expect(en.activity.feed.loadMore).toBeTypeOf("string");
    expect(en.activity.bell.title).toBeTypeOf("string");
    expect(en.activity.bell.empty).toBeTypeOf("string");
    expect(en.activity.bell.viewAll).toBeTypeOf("string");
  });
});

import { de } from "@/lib/i18n/locales/de";

describe("de i18n activity block", () => {
  it("has the same activity keys as en", () => {
    const enKeys = Object.keys(en.activity.actions).sort();
    const deKeys = Object.keys(de.activity.actions).sort();
    expect(deKeys).toEqual(enKeys);
    expect(de.activity.feed.title).toBeTypeOf("string");
    expect(de.activity.bell.title).toBeTypeOf("string");
  });
});

import { buildT } from "@/lib/i18n/index";
import { formatActivityLabel } from "@/lib/utils/activity-format";

describe("the network actions (#57)", () => {
  const NEW_ACTIONS = [
    "NETWORK_UPDATED",
    "NETWORK_MEMBER_ADDED",
    "NETWORK_MEMBER_ROLE_CHANGED",
    "NETWORK_MEMBER_REMOVED",
    "NETWORK_CONSOLE_COMMAND",
  ] as const;
  const ran = { networkName: "Hub", command: "<b>tasks list</b>", outcome: "requested" };

  it("says a console command with its full text, as it was typed", () => {
    for (const dict of [en, de]) {
      const label = formatActivityLabel(buildT(dict), "NETWORK_CONSOLE_COMMAND", "ada", ran);
      expect(label).toContain("<b>tasks list</b>");
      expect(label).toContain("Hub");
      expect(label).toContain("ada");
    }
  });

  it("says when the console answered with a hint, or refused the command", () => {
    const t = buildT(en);
    expect(formatActivityLabel(t, "NETWORK_CONSOLE_COMMAND", "ada", { ...ran, outcome: "hint" })).toBe(
      t("activity.actions.NETWORK_CONSOLE_COMMAND_HINT", { actor: "ada", command: "<b>tasks list</b>", network: "Hub" }),
    );
    expect(formatActivityLabel(t, "NETWORK_CONSOLE_COMMAND", "ada", { ...ran, outcome: "refused" })).toBe(
      t("activity.actions.NETWORK_CONSOLE_COMMAND_REFUSED", { actor: "ada", command: "<b>tasks list</b>", network: "Hub" }),
    );
    expect(formatActivityLabel(t, "NETWORK_CONSOLE_COMMAND", "ada", { ...ran, outcome: "hint" })).not.toBe(
      formatActivityLabel(t, "NETWORK_CONSOLE_COMMAND", "ada", ran),
    );
  });

  it("does not read placeholders inside the command", () => {
    const label = formatActivityLabel(buildT(en), "NETWORK_CONSOLE_COMMAND", "ada", { ...ran, command: "say {actor}" });
    expect(label).toContain("say {actor}");
  });

  it("names the member and the network of a member change", () => {
    const t = buildT(en);
    const details = { networkName: "Hub", member: "bob", role: "viewer", from: "viewer", to: "manager" };
    for (const action of ["NETWORK_MEMBER_ADDED", "NETWORK_MEMBER_ROLE_CHANGED", "NETWORK_MEMBER_REMOVED"]) {
      const label = formatActivityLabel(t, action, "ada", details);
      expect(label).toContain("bob");
      expect(label).toContain("Hub");
    }
  });

  it("says when it is not known whether a change was made, for every change to a network", () => {
    const details = { networkName: "{actor} Hub", member: "bob", role: "viewer", from: "viewer", to: "manager" };
    for (const dict of [en, de]) {
      const t = buildT(dict);
      for (const action of ["NETWORK_CREATED", ...NEW_ACTIONS.filter((a) => a !== "NETWORK_CONSOLE_COMMAND")]) {
        const done = formatActivityLabel(t, action, "ada", details);
        const unknown = formatActivityLabel(t, action, "ada", { ...details, result: "unknown" });
        expect(unknown.startsWith(done)).toBe(true);
        expect(unknown).toContain(dict.activity.outcomeUnknown);
        expect(done).not.toContain(dict.activity.outcomeUnknown);
      }
    }
  });

  it("has a label and an audit label for every new action, in en and de, and the network group", () => {
    for (const dict of [en, de]) {
      for (const action of NEW_ACTIONS) {
        expect(dict.activity.actions[action]).toBeTypeOf("string");
        expect(dict.activity.audit.actionLabels[action]).toBeTypeOf("string");
      }
      expect(dict.activity.actions.NETWORK_CONSOLE_COMMAND_HINT).toBeTypeOf("string");
      expect(dict.activity.actions.NETWORK_CONSOLE_COMMAND_REFUSED).toBeTypeOf("string");
      expect(dict.activity.audit.groups.network).toBeTypeOf("string");
    }
  });
});
