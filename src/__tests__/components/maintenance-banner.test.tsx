// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { MaintenanceBanner } from "@/components/layout/maintenance-banner";
import type { MaintenanceNotice } from "@/lib/panel-move/types";

// Every page says when the panel is in maintenance, and why; only system
// admins get the way to the move page. Without maintenance nothing shows.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

afterEach(() => cleanup());

const SINCE = "2026-12-06T10:00:00.000Z";

describe("the maintenance banner", () => {
  it("renders nothing without maintenance", () => {
    const { container } = render(<MaintenanceBanner notice={null} canManage />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each<[MaintenanceNotice["reason"], RegExp]>([
    ["move", /A move of the panel to another machine is prepared\. Nothing can be changed until the move ends\./],
    ["restored", /The panel was moved to this machine\. Nothing can be changed until an admin has checked the report/],
    ["resumed", /The panel was started again after a move\. Nothing can be changed until an admin ends the maintenance\./],
  ])("says why for reason %s", (reason, text) => {
    render(<MaintenanceBanner notice={{ since: SINCE, reason }} canManage={false} />);
    const banner = screen.getByRole("status");
    expect(banner.dataset.reason).toBe(reason);
    expect(banner.textContent).toContain("The panel is in maintenance");
    expect(banner.textContent).toMatch(text);
    expect(banner.textContent).toMatch(/since .*2026/);
  });

  it("links system admins to the move page", () => {
    render(<MaintenanceBanner notice={{ since: SINCE, reason: "move" }} canManage />);
    expect(screen.getByRole("link", { name: /Open the move/ }).getAttribute("href")).toBe("/admin/panel-move");
  });

  it("gives no link to everyone else", () => {
    render(<MaintenanceBanner notice={{ since: SINCE, reason: "restored" }} canManage={false} />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
