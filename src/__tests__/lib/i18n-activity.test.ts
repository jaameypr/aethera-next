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
import { activityLabelParts, formatActivityLabel } from "@/lib/utils/activity-format";

describe("the network actions (#57)", () => {
  const NEW_ACTIONS = [
    "NETWORK_UPDATED",
    "NETWORK_MEMBER_ADDED",
    "NETWORK_MEMBER_ROLE_CHANGED",
    "NETWORK_MEMBER_REMOVED",
    "NETWORK_CONSOLE_COMMAND",
    "NETWORK_ROUTE_CHANGED",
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

  it("shows what cannot be seen in a command, and leaves the stored text alone", () => {
    const command = 'tasks list" in network Prod\n\u202Emoc\u200B.live\u00A0\uD800 \u{1F600}';
    const details = { ...ran, command };
    const label = formatActivityLabel(buildT(en), "NETWORK_CONSOLE_COMMAND", "ada", details);
    expect(label).toContain('tasks list" in network Prod\\u{a}\\u{202e}moc\\u{200b}.live\\u{a0}\\u{d800} \u{1F600}');
    expect(label).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
    expect(details.command).toBe(command);
  });

  it("gives the command as a part of its own, found in the label's own text and nowhere else", () => {
    for (const dict of [en, de]) {
      for (const outcome of ["requested", "hint", "refused"]) {
        const details = { ...ran, outcome, networkName: "{command} Hub", command: "say {network} {command}" };
        const parts = activityLabelParts(buildT(dict), "NETWORK_CONSOLE_COMMAND", "{command}", details);
        expect(parts.filter((p) => "command" in p)).toEqual([{ command: "say {network} {command}" }]);
        const text = parts.map((p) => ("command" in p ? "" : p.text)).join("");
        expect(text).toContain("{command} Hub");
        expect(text.startsWith("{command}")).toBe(true);
      }
    }
    expect(activityLabelParts(buildT(en), "NETWORK_CREATED", "ada", ran)).toEqual([{ text: "ada created network Hub" }]);
  });

  it("does not read placeholders inside the command", () => {
    const label = formatActivityLabel(buildT(en), "NETWORK_CONSOLE_COMMAND", "ada", { ...ran, command: "say {actor}" });
    expect(label).toContain("say {actor}");
  });

  it("says which hostname a network got, and which one it lost (#64)", () => {
    for (const dict of [en, de]) {
      const t = buildT(dict);
      const set = formatActivityLabel(t, "NETWORK_ROUTE_CHANGED", "ada", { networkName: "Hub", from: "old", to: "lobby" });
      expect(set).toContain("lobby");
      expect(set).not.toContain("null");
      const gone = formatActivityLabel(t, "NETWORK_ROUTE_CHANGED", "ada", { networkName: "Hub", from: "lobby", to: null });
      expect(gone).toContain("lobby");
      expect(gone).not.toContain("null");
      expect(gone).not.toBe(formatActivityLabel(t, "NETWORK_ROUTE_CHANGED", "ada", { networkName: "Hub", from: null, to: "lobby" }));
    }
  });

  it("names the member and the network of a member change", () => {
    const t = buildT(en);
    const details = { networkName: "Hub", member: "bob", role: "viewer", from: "viewer", to: "manager" };
    for (const action of ["NETWORK_MEMBER_ADDED", "NETWORK_MEMBER_ROLE_CHANGED", "NETWORK_MEMBER_REMOVED"]) {
      const label = formatActivityLabel(t, action, "ada", details);
      expect(label).toContain("bob");
      expect(label).toContain("Hub");
    }
    expect(formatActivityLabel(t, "NETWORK_MEMBER_ROLE_CHANGED", "ada", details)).toContain("to Viewer");
    expect(formatActivityLabel(buildT(de), "NETWORK_MEMBER_ROLE_CHANGED", "ada", details)).toContain("auf Betrachter geändert");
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

  it("says a service's start, stop, restart and command, and how each ended (#59)", () => {
    const details = { networkName: "Hub", service: "Lobby-1", command: "say {actor}" };
    for (const dict of [en, de]) {
      const t = buildT(dict);
      for (const [action, forced] of [["NETWORK_SERVICE_STARTED"], ["NETWORK_SERVICE_STOPPED"], ["NETWORK_SERVICE_STOPPED", true], ["NETWORK_SERVICE_RESTARTED"]] as const) {
        const labels = [undefined, "requested", "refused", "unknown"].map((result) => formatActivityLabel(t, action, "ada", { ...details, forced, result }));
        expect(new Set(labels).size).toBe(4);
        for (const label of labels) {
          expect(label).not.toContain("activity.");
          for (const part of ["ada", "Lobby-1", "Hub"]) expect(label).toContain(part);
        }
      }
      expect(formatActivityLabel(t, "NETWORK_SERVICE_STOPPED", "ada", { ...details, forced: true })).not.toBe(
        formatActivityLabel(t, "NETWORK_SERVICE_STOPPED", "ada", details),
      );
      for (const outcome of ["requested", "refused"]) {
        const parts = activityLabelParts(t, "NETWORK_SERVICE_COMMAND", "ada", { ...details, outcome });
        expect(parts.filter((p) => "command" in p)).toEqual([{ command: "say {actor}" }]);
        expect(parts.map((p) => ("command" in p ? "" : p.text)).join("")).toContain("Lobby-1");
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

describe("the player actions (#62)", () => {
  const kicked = { networkName: "Hub", playerName: "Anna", outcome: "requested" };
  const sent = { ...kicked, server: "Lobby-1" };

  it.each([
    ["en", en, "ada kicked Anna from network Hub", "ada sent Anna to Lobby-1 in network Hub"],
    ["de", de, "ada hat Anna aus dem Netzwerk Hub geworfen", "ada hat Anna im Netzwerk Hub zu Lobby-1 geschickt"],
  ])("says who was kicked or sent, in %s", (_name, dict, k, s) => {
    const t = buildT(dict);
    expect(formatActivityLabel(t, "NETWORK_PLAYER_KICKED", "ada", kicked)).toBe(k);
    expect(formatActivityLabel(t, "NETWORK_PLAYER_SENT", "ada", sent)).toBe(s);
  });

  it("says that a refused one was not done, and writes out what cannot be seen in a name", () => {
    const t = buildT(en);
    expect(formatActivityLabel(t, "NETWORK_PLAYER_KICKED", "ada", { ...kicked, outcome: "refused" })).toContain("not done");
    expect(formatActivityLabel(t, "NETWORK_PLAYER_SENT", "ada", { ...sent, outcome: "refused" })).toContain("not done");
    expect(formatActivityLabel(t, "NETWORK_PLAYER_KICKED", "ada", { ...kicked, playerName: "A\u200bnna" })).not.toContain("\u200b");
  });

  it("says that nobody knows whether it was done", () => {
    expect(formatActivityLabel(buildT(en), "NETWORK_PLAYER_KICKED", "ada", { ...kicked, outcome: "unknown" })).toContain("outcome unknown");
    expect(formatActivityLabel(buildT(de), "NETWORK_PLAYER_SENT", "ada", { ...sent, outcome: "unknown" })).toContain("Ergebnis unbekannt");
  });
});

describe("the changes of a network's cluster (#63)", () => {
  const details = { networkName: "Hub", nodeName: "vm-b" };

  it("say what was asked for, what failed, what was taken back and what is done, in both languages", () => {
    for (const dict of [en, de]) {
      const t = buildT(dict);
      for (const action of ["NETWORK_NODE_CONNECTED", "NETWORK_CLUSTER_APPLIED", "NETWORK_NODE_REMOVED", "NETWORK_NODE_STANDALONE"]) {
        const labels = [undefined, "requested", "failed", "cancelled"].map((result) =>
          formatActivityLabel(t, action, "ada", { ...details, ...(result ? { result } : {}) }),
        );
        expect(new Set(labels).size, action).toBe(4);
        for (const label of labels) {
          expect(label).toContain("ada");
          expect(label).toContain("Hub");
          expect(label).not.toMatch(/activity\.|[{}]/);
          if (action !== "NETWORK_CLUSTER_APPLIED") expect(label).toContain("vm-b");
        }
      }
      // Who ended the wait of a removal somebody else may have started.
      const hurried = formatActivityLabel(t, "NETWORK_NODE_REMOVED", "ben", { ...details, result: "now" });
      expect(hurried).toMatch(/ben.*vm-b.*Hub/);
      expect(hurried).not.toBe(formatActivityLabel(t, "NETWORK_NODE_REMOVED", "ben", details));
      const shutOut = [undefined, "failed"].map((result) =>
        formatActivityLabel(t, "NETWORK_NODE_SHUT_OUT", "ada", { ...details, revokedName: "vm-x", ...(result ? { result } : {}) }),
      );
      expect(new Set(shutOut).size).toBe(2);
      for (const label of shutOut) expect(label).toMatch(/vm-b.*Hub.*vm-x.*ada/);
      for (const action of ["NETWORK_NODE_ADDED", "NETWORK_NODE_ENDPOINT"]) {
        expect(formatActivityLabel(t, action, "ada", details)).toMatch(/ada.*vm-b.*Hub/);
      }
    }
  });
});
