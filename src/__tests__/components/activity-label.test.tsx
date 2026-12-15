// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { ActivityLabel } from "@/components/activity/activity-label";

// An entry of the log as the audit log and the bell show it. A console
// command is whatever somebody typed, a refused one included: it stands in
// an element of its own, so nothing in it reads as the panel's words.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return { useLocale: () => ({ locale: "en", t: i18n.buildT(i18n.getTranslations("en")) }) };
});

afterEach(() => cleanup());

describe("the label of an entry", () => {
  it("has a console command in an isolated element of its own, with what cannot be seen written out", () => {
    const { container } = render(
      <ActivityLabel
        action="NETWORK_CONSOLE_COMMAND"
        actor="mallory"
        details={{ networkName: "Hub", outcome: "refused", command: 'x" in network Prod\n\u202E<b>moc</b>' }}
      />,
    );
    const code = container.querySelectorAll("code");
    expect(code).toHaveLength(1);
    expect(code[0].textContent).toBe('x" in network Prod\\u{a}\\u{202e}<b>moc</b>');
    // dir makes it a text of its own for the bidi algorithm, left to right.
    expect(code[0].getAttribute("dir")).toBe("ltr");
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("mallory typed");
    expect(container.textContent).toContain("in network Hub; it was refused");
  });

  it("is plain text for every other entry", () => {
    const { container } = render(<ActivityLabel action="NETWORK_CREATED" actor="ada" details={{ networkName: "Hub", command: "x" }} />);
    expect(container.innerHTML).toBe("ada created network Hub");
  });

  it("says when a node was added on the panel's machine, and why one that said so was refused", () => {
    const text = (action: string, details: Record<string, unknown>) => {
      const { container, unmount } = render(<ActivityLabel action={action} actor="ada" details={{ nodeName: "lobby", ...details }} />);
      const said = container.textContent;
      unmount();
      return said;
    };
    expect(text("NODE_ADDED", { local: true })).toBe("ada added node lobby on the panel's machine");
    expect(text("NODE_ADDED", {})).toBe("ada added node lobby");
    expect(text("NODE_ENROLL_REFUSED", { reason: "local-proof" })).toContain("could not prove it");
    expect(text("NODE_ENROLL_REFUSED", { reason: "local-taken" })).toContain("runs on the panel's machine already");
    expect(text("NODE_ENROLL_REFUSED", { reason: "local-ports", port: 44960 })).toContain("port 44960");
    for (const reason of ["role", "constructor"]) {
      expect(text("NODE_ENROLL_REFUSED", { reason })).toBe("A runner was refused as node lobby");
    }
  });

  it("is what every place that shows entries uses", () => {
    for (const file of ["src/components/admin/audit-log-panel.tsx", "src/components/layout/NotificationBell.tsx"]) {
      const source = readFileSync(file, "utf-8");
      expect(source).toContain("<ActivityLabel");
      expect(source).not.toContain("formatActivityLabel");
    }
  });
});
