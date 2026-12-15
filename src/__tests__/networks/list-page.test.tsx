// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

// /networks: the user's own networks, each with name, key, role and node
// counts; the "New network" link only for who may create one.

const { checkPermission, networksOpenTo, nodeCountsByNetwork } = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  networksOpenTo: vi.fn(),
  nodeCountsByNetwork: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({ requireSession: vi.fn(async () => ({ userId: "u1", roles: [] })) }));
vi.mock("@/lib/services/permission-check", () => ({ checkPermission }));
vi.mock("@/lib/networks/network-access", () => ({ networksOpenTo }));
vi.mock("@/lib/networks/network-nodes", () => ({ nodeCountsByNetwork }));
vi.mock("@/lib/i18n/server", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return { getServerT: async () => ({ t: i18n.buildT(i18n.getTranslations("en")), locale: "en" }) };
});
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import NetworksPage from "@/app/(app)/networks/page";

const ROW = { id: "n1", key: "lobby", name: "Lobby net", description: "The hub", role: "viewer" as const };

beforeEach(() => {
  checkPermission.mockResolvedValue(false);
  networksOpenTo.mockResolvedValue([ROW]);
  nodeCountsByNetwork.mockResolvedValue(new Map([["n1", { nodes: 2, online: 1 }]]));
});
afterEach(() => cleanup());

describe("the networks page", () => {
  it("shows the name, the key, the role badge and the node counts of each network", async () => {
    render(await NetworksPage());
    expect(screen.getByText("Lobby net")).toBeTruthy();
    expect(screen.getByText("lobby")).toBeTruthy();
    expect(screen.getByText("Viewer")).toBeTruthy();
    expect(screen.getByText("The hub")).toBeTruthy();
    expect(screen.getByText("2 nodes, 1 online")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Lobby net/ }).getAttribute("href")).toBe("/networks/lobby");
  });

  it("shows no 'New network' link to who may not create one", async () => {
    render(await NetworksPage());
    expect(screen.queryByRole("link", { name: "New network" })).toBeNull();
  });

  it("shows the link to who holds networks.create", async () => {
    checkPermission.mockImplementation(async (_u: string, p: string) => p === "networks.create");
    render(await NetworksPage());
    expect(screen.getByRole("link", { name: "New network" }).getAttribute("href")).toBe("/networks/new");
  });

  it("says so when the user is in no network, and counts a network without nodes as such", async () => {
    networksOpenTo.mockResolvedValue([]);
    render(await NetworksPage());
    expect(screen.getByText("You are in no network yet")).toBeTruthy();
    cleanup();
    networksOpenTo.mockResolvedValue([ROW]);
    nodeCountsByNetwork.mockResolvedValue(new Map());
    render(await NetworksPage());
    expect(screen.getByText("No nodes yet")).toBeTruthy();
  });
});
