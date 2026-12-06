// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Admin → System: the card that leads to moving the panel is there only for
// those who may move it, and it says when the panel is in maintenance.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

// The live charts stream from the panel; not what this is about.
vi.mock("@/components/admin/SystemMetricsCharts", () => ({ default: () => null }));
vi.mock("@/components/ui/animated-counter", () => ({
  AnimatedCounter: ({ value }: { value: number }) => <span>{value}</span>,
}));

const DATA = {
  docker: null,
  memory: { total: 8 * 2 ** 30, free: 4 * 2 ** 30, used: 4 * 2 ** 30 },
  containers: [],
  containerCount: { total: 0, running: 0 },
};

afterEach(() => cleanup());

describe("the move-this-panel card", () => {
  it("is not there without the permission", () => {
    render(<AdminDashboardClient data={DATA} />);
    expect(screen.queryByTestId("move-panel-card")).toBeNull();
    expect(screen.queryByText("Move this panel")).toBeNull();
  });

  it("leads to the move page for those who may move the panel", () => {
    render(<AdminDashboardClient data={DATA} canMovePanel />);
    const card = screen.getByTestId("move-panel-card");
    expect(within(card).getByText("Move this panel")).toBeTruthy();
    expect(within(card).getByRole("link", { name: /Open/ }).getAttribute("href")).toBe("/admin/panel-move");
    expect(within(card).queryByText(/In maintenance/)).toBeNull();
  });

  it("says when the panel is in maintenance", () => {
    render(
      <AdminDashboardClient
        data={DATA}
        canMovePanel
        maintenance={{ since: "2026-12-06T10:00:00.000Z", reason: "restored" }}
      />,
    );
    expect(
      within(screen.getByTestId("move-panel-card")).getByText("In maintenance: the report of the restore waits to be checked."),
    ).toBeTruthy();
  });
});
