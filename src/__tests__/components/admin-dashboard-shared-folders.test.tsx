// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Admin → System: servers of one host that share a folder name (from before
// the panel refused that) are listed, so an admin can move or delete all but
// one of them. Nothing was renamed; the card only says so.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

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

describe("the card of shared folder names", () => {
  it("is not there when no folder name is shared", () => {
    render(<AdminDashboardClient data={DATA} canMovePanel sharedFolders={[]} />);
    expect(screen.queryByTestId("shared-folders-card")).toBeNull();
  });

  it("lists each shared name with its host and its servers, and says nothing was renamed", () => {
    render(
      <AdminDashboardClient
        data={DATA}
        canMovePanel
        sharedFolders={[
          { hostName: null, folder: "a-b-c", servers: ["a/b-c", "a-b/c"] },
          { hostName: "node-one", folder: "x-y-z", servers: ["x/y-z", "x-y/z"] },
        ]}
      />,
    );

    const card = screen.getByTestId("shared-folders-card");
    expect(within(card).getByText("Servers that share a folder name")).toBeTruthy();
    expect(within(card).getByText(/Nothing was renamed/)).toBeTruthy();
    const rows = within(card).getAllByTestId("shared-folder-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("a-b-c");
    expect(rows[0].textContent).toContain("This machine");
    expect(rows[0].textContent).toContain("a/b-c, a-b/c");
    expect(rows[1].textContent).toContain("node-one");
  });
});
