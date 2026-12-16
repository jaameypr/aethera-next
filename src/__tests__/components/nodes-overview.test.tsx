// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { NodesOverview } from "@/components/networks/diagram/nodes-overview";
import type { OverviewNodeRow } from "@/components/networks/diagram/overview";
import { stubStorage } from "./fake-storage";

// The overview on Admin → Nodes, as a diagram and as a list. It only shows.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const value = { locale: "en", t: i18n.buildT(i18n.getTranslations("en")), setLocale: vi.fn(), isPending: false };
  return { useLocale: () => value };
});
vi.mock("@/context/theme-context", () => ({ useTheme: () => ({ theme: "dark", setTheme: vi.fn() }) }));

const HUB = { id: "n1", key: "hub", name: "Hub" };
const row = (name: string, over: Partial<OverviewNodeRow> = {}): OverviewNodeRow => ({
  id: name,
  name,
  state: "active",
  online: true,
  connected: true,
  lastSeenAt: "2026-01-02T13:05:00.000Z",
  serverCount: 2,
  role: "servers",
  network: null,
  ...over,
});
const NODES = [
  row("falkenstein", { online: false, connected: false }),
  row("vm-1", { role: "cloudnet", network: HUB }),
  row("own", { role: "cloudnet", network: HUB }),
];
const NETWORKS = [{ ...HUB, players: 3, old: false, nodes: [{ id: "own", cloudnetAlive: true, local: true, services: 1, old: false }] }];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  stubStorage();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the overview of all networks and nodes", () => {
  it("draws the panel, the networks and the machines; no box is a button", async () => {
    const { container } = render(<NodesOverview local={{ serverCount: 1 }} nodes={NODES} networks={NETWORKS} />);
    const own = (await screen.findByText("own")).closest(".react-flow__node")!;
    expect(own.textContent).toContain("Force mode");
    for (const text of ["Aethera panel", "Hub", "2 nodes · 3 players", "vm-1", "falkenstein", "This machine"]) expect(screen.getByText(text)).toBeTruthy();
    expect(container.querySelectorAll(".react-flow__node button")).toHaveLength(0);
    expect(container.querySelector(".react-flow__node.draggable")).toBeNull();
  });

  it("says the same as a list", async () => {
    render(<NodesOverview local={{ serverCount: 1 }} nodes={NODES} networks={NETWORKS} />);
    await act(async () => {
      fireEvent.mouseDown(screen.getByRole("tab", { name: "List" }), { button: 0 });
    });
    const items = within(screen.getByRole("tabpanel")).getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toContainEqual(expect.stringMatching(/^falkensteinDisconnected since .+2 servers$/));
    expect(items).toContainEqual("ownForce modeConnected1 service");
    expect(items).toContainEqual("This machine1 server");
  });

  it("is not there for a panel with nothing but its own machine", () => {
    const { container } = render(<NodesOverview local={{ serverCount: 1 }} nodes={[]} networks={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
