// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";

// Admin → System: the routing card for the panel's own machine.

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

const DATA = {
  docker: null,
  memory: { total: 8 * 2 ** 30, free: 4 * 2 ** 30, used: 4 * 2 ** 30 },
  containers: [],
  containerCount: { total: 0, running: 0 },
};

afterEach(() => cleanup());

function answer(body: unknown) {
  globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }) as Response) as unknown as typeof fetch;
}

describe("the routing card of Admin → System", () => {
  it("shows the domain field and the router for this machine", async () => {
    answer({
      domain: "mc.example.com",
      routing: "on",
      online: true,
      localHostOff: false,
      state: { router: "running", current: true, startedAt: 1, detail: null, routes: [{ name: "a", live: true }], networks: 1 },
    });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    expect(screen.getByText("Routing on this machine")).toBeTruthy();
    expect(screen.getByText("Players reach servers on this machine by name on port 25565.")).toBeTruthy();
    await screen.findByText("Router runs · 1 addresses");
    expect((screen.getByLabelText("Players' domain") as HTMLInputElement).value).toBe("mc.example.com");
  });

  it("shows the hint when this machine's servers run on its node", async () => {
    answer({ domain: null, routing: "off", online: false, localHostOff: true, state: null });
    render(<AdminDashboardClient data={DATA} canManageNodes />);
    await screen.findByText("This machine's servers run on its node. Set the players' domain there.");
    expect(screen.queryByLabelText("Players' domain")).toBeNull();
  });

  it("is not there without nodes.manage", () => {
    render(<AdminDashboardClient data={DATA} />);
    expect(screen.queryByText("Routing on this machine")).toBeNull();
  });
});
