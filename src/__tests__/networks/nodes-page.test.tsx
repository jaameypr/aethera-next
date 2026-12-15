// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render } from "@testing-library/react";

// Admin → Nodes with the overview of every network: for who holds
// nodes.manage, which is no right to a network itself.

const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  getNetworksOverview: vi.fn(),
  listNodes: vi.fn(),
  shown: vi.fn(),
}));
vi.mock("@/lib/auth/guards", () => ({ requirePermission: mocks.requirePermission }));
vi.mock("@/lib/db/connection", () => ({ connectDB: async () => {} }));
vi.mock("@/lib/db/models/project", () => ({
  ProjectModel: { find: () => ({ select: () => ({ sort: () => ({ lean: async () => [] }) }) }) },
}));
vi.mock("@/lib/nodes/node.service", () => ({ listNodes: mocks.listNodes, localHostRow: async () => ({ serverCount: 1 }) }));
vi.mock("@/lib/nodes/setup", () => ({ nodeSetup: () => ({ ready: true }), updateCommand: () => null, cloudnetUpdateCommand: () => null }));
vi.mock("@/lib/networks/network-state", () => ({ getNetworksOverview: mocks.getNetworksOverview }));
vi.mock("@/components/admin/nodes-panel", () => ({
  NodesPanel: (props: unknown) => {
    mocks.shown(props);
    return null;
  },
}));

import AdminNodesPage from "@/app/(app)/admin/nodes/page";

const NETWORKS = [{ id: "n1", key: "hub", name: "Hub", players: 3, nodes: [] }];

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listNodes.mockResolvedValue([{ id: "a" }]);
  mocks.getNetworksOverview.mockResolvedValue(NETWORKS);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the page Admin → Nodes", () => {
  it("reads nothing of any network before nodes.manage was asked for", async () => {
    mocks.requirePermission.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(AdminNodesPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.requirePermission).toHaveBeenCalledWith("nodes.manage");
    expect(mocks.getNetworksOverview).not.toHaveBeenCalled();
    expect(mocks.listNodes).not.toHaveBeenCalled();
  });

  it("has the networks for the overview", async () => {
    render(await AdminNodesPage());
    expect(mocks.shown.mock.lastCall![0]).toMatchObject({ initialNodes: [{ id: "a" }], networks: NETWORKS });
  });

  it("shows the nodes also when the networks cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.getNetworksOverview.mockRejectedValue(new Error("no database"));
    render(await AdminNodesPage());
    expect(mocks.shown.mock.lastCall![0]).toMatchObject({ initialNodes: [{ id: "a" }], networks: [] });
    expect(warn).toHaveBeenCalled();
  });
});
