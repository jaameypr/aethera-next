// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { NodesPanel } from "@/components/admin/nodes-panel";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Whether a host makes its servers' containers hardened
// (AETHERA_SERVER_HARDENING), as the admin sees it: each node on Admin →
// Nodes by what its runner said last (unknown when its runner is too old to
// say, or has not answered yet), and the panel's own machine there and on
// Admin → System.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/components/admin/SystemMetricsCharts", () => ({ default: () => null }));
vi.mock("@/components/ui/animated-counter", () => ({
  AnimatedCounter: ({ value }: { value: number }) => <span>{value}</span>,
}));

globalThis.fetch = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response) as unknown as typeof fetch;

const LOCAL = {
  id: "local",
  online: true as const,
  version: "1.2.3",
  capacity: null,
  serverCount: 0,
};
type Support = "current" | "update" | "too-old" | "too-new" | null;
function node(id: string, name: string, serverHardening: boolean | null, runnerSupport: Support = "current") {
  return {
    id,
    name,
    state: "active" as const,
    online: true,
    runnerVersion: "1.2.3",
    hostname: name,
    keyFingerprint: "SHA256:abc",
    capacity: null,
    capacityAt: null,
    lastSeenAt: new Date().toISOString(),
    enrolledAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    serverHardening,
    runnerSupport,
  };
}

afterEach(() => cleanup());

describe("Admin → Nodes", () => {
  it("says of each node whether it hardens, or that its runner needs an update to say", () => {
    render(
      <NodesPanel
        initialLocal={{ ...LOCAL, serverHardening: true }}
        initialNodes={[
          node("65f0000000000000000000a1", "aachen", true),
          node("65f0000000000000000000a2", "bonn", false),
          node("65f0000000000000000000a3", "celle", null, "update"),
        ]}
        setup={{ ready: true }}
      />,
    );
    const rows = screen.getAllByTestId("node-row");
    expect(within(rows[0]).getByText("Hardened")).toBeTruthy();
    expect(within(rows[1]).getByText("Hardened")).toBeTruthy();
    expect(within(rows[2]).getByText("Not hardened")).toBeTruthy();
    expect(within(rows[3]).getByText("Hardening unknown (runner needs an update)")).toBeTruthy();
  });

  it.each([
    ["update", "Hardening unknown (runner needs an update)"],
    ["too-old", "Hardening unknown (runner needs an update)"],
    // A runner that can say it, but has not answered yet; or one the panel has not heard since it started.
    ["current", "Hardening not known yet"],
    [null, "Hardening not known yet"],
    ["too-new", "Hardening not known yet"],
  ] as [Support, string][])("says of a node whose runner did not say, with its runner %s: %s", (support, text) => {
    render(
      <NodesPanel
        initialLocal={{ ...LOCAL, serverHardening: true }}
        initialNodes={[node("65f0000000000000000000a3", "celle", null, support)]}
        setup={{ ready: true }}
      />,
    );
    const row = screen.getAllByTestId("node-row")[1];
    expect(within(row).getByText(text)).toBeTruthy();
    if (text === "Hardening not known yet") expect(within(row).queryByText(/needs an update/)).toBeNull();
  });

  it("says the panel's own machine does not harden when it does not", () => {
    render(<NodesPanel initialLocal={{ ...LOCAL, serverHardening: false }} initialNodes={[]} setup={{ ready: true }} />);
    expect(within(screen.getAllByTestId("node-row")[0]).getByText("Not hardened")).toBeTruthy();
  });
});

describe("Admin → System", () => {
  const DATA = {
    docker: null,
    memory: { total: 8 * 2 ** 30, free: 4 * 2 ** 30, used: 4 * 2 ** 30 },
    containers: [],
    containerCount: { total: 0, running: 0 },
  };

  it.each([
    [true, "Hardened"],
    [false, "Not hardened"],
  ])("has a line for the panel's own machine: %s", (hardens, text) => {
    render(<AdminDashboardClient data={{ ...DATA, serverHardening: hardens }} />);
    const line = screen.getByTestId("hardening-line");
    expect(line.textContent).toContain("Server hardening on this machine");
    expect(within(line).getByText(text)).toBeTruthy();
  });
});
