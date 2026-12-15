// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";

// /networks/<key>/console: only for those with network.node-console there,
// asked before anything is read; the page is given no more of a node than
// its id, its name and whether it is online.

const { requireNetworkPage, listNodesOfNetwork, checkPermission, shown, steps } = vi.hoisted(() => ({
  steps: vi.fn(),
  requireNetworkPage: vi.fn(),
  checkPermission: vi.fn(),
  listNodesOfNetwork: vi.fn(),
  shown: vi.fn(),
}));
vi.mock("@/lib/networks/page-guard", () => ({ requireNetworkPage }));
vi.mock("@/lib/networks/network-nodes", () => ({ listNodesOfNetwork }));
vi.mock("@/lib/services/permission-check", () => ({ checkPermission }));
vi.mock("@/components/networks/network-console", () => ({
  NetworkConsole: (props: unknown) => {
    shown(props);
    return null;
  },
}));

vi.mock("@/components/networks/first-steps-when-empty", () => ({
  FirstStepsWhenEmpty: (props: unknown) => {
    steps(props);
    return null;
  },
}));

import ConsolePage from "@/app/(app)/networks/[key]/console/page";

const page = () => ConsolePage({ params: Promise.resolve({ key: "lobby" }) });
const row = (id: string, state: string, online = false) => ({ id, name: `cn-${id}`, state, online, cloudnetVersion: "4.0.0-RC17" });

beforeEach(() => {
  requireNetworkPage.mockReset().mockResolvedValue({ session: { userId: "u1" }, access: { id: "net1", key: "lobby", name: "Hub" } });
  listNodesOfNetwork.mockReset().mockResolvedValue([row("a", "active", true), row("b", "active"), row("p", "pending"), row("r", "revoked")]);
  checkPermission.mockReset().mockResolvedValue(false);
  shown.mockReset();
  steps.mockReset();
});
afterEach(() => cleanup());

describe("the console page", () => {
  it("asks for network.node-console in this network before it reads a node", async () => {
    requireNetworkPage.mockRejectedValue(new Error("NEXT_REDIRECT"));
    await expect(page()).rejects.toThrow("NEXT_REDIRECT");
    expect(requireNetworkPage).toHaveBeenCalledWith("lobby", "network.node-console");
    expect(listNodesOfNetwork).not.toHaveBeenCalled();
  });

  it("shows the console of the network's active nodes", async () => {
    render(await page());
    expect(listNodesOfNetwork).toHaveBeenCalledWith("net1");
    expect(shown).toHaveBeenCalledWith({
      networkKey: "lobby",
      nodes: [
        { id: "a", name: "cn-a", online: true },
        { id: "b", name: "cn-b", online: false },
      ],
      userId: "u1",
      canManageNodes: false,
    });
  });

  it("knows who may manage the panel's nodes, to say what to do about one", async () => {
    checkPermission.mockResolvedValue(true);
    render(await page());
    expect(checkPermission).toHaveBeenCalledWith("u1", "nodes.manage");
    expect(shown).toHaveBeenCalledWith(expect.objectContaining({ canManageNodes: true }));
  });

  it("offers the first steps where a node can be asked whether there is a service", async () => {
    render(await page());
    expect(steps).toHaveBeenCalledWith({ networkId: "net1", networkKey: "lobby" });
    steps.mockReset();
    listNodesOfNetwork.mockResolvedValue([row("b", "active"), row("p", "pending", true)]);
    render(await page());
    expect(steps).not.toHaveBeenCalled();
  });

  it("never renders markup of its own making", () => {
    for (const file of ["src/app/(app)/networks/[key]/console/page.tsx", "src/components/networks/network-console.tsx", "src/components/networks/network-first-steps.tsx"]) {
      expect(readFileSync(file, "utf-8")).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/);
    }
  });
});
