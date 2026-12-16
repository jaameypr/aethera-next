// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { networkPermissionsOf, type NetworkRole } from "@/lib/networks/permissions";

// /networks/<key>: the network's start page, for everyone with network.view
// there. It is told what it may offer, and nothing of the network itself.

const { requireNetworkPage, shown } = vi.hoisted(() => ({ requireNetworkPage: vi.fn(), shown: vi.fn() }));
vi.mock("@/lib/networks/page-guard", () => ({ requireNetworkPage }));
vi.mock("@/components/networks/diagram/network-diagram", () => ({
  NetworkDiagram: (props: unknown) => {
    shown(props);
    return null;
  },
}));

import NetworkPage from "@/app/(app)/networks/[key]/page";

const page = () => NetworkPage({ params: Promise.resolve({ key: "lobby" }) });
const as = (role: NetworkRole) =>
  requireNetworkPage.mockResolvedValue({ session: { userId: "u1" }, access: { id: "net1", key: "lobby", name: "Hub", role, permissions: networkPermissionsOf(role) } });

beforeEach(() => {
  requireNetworkPage.mockReset();
  shown.mockReset();
});
afterEach(() => cleanup());

describe("the start page of a network", () => {
  it("asks for network.view in this network first", async () => {
    requireNetworkPage.mockRejectedValue(new Error("NEXT_NOT_FOUND"));
    await expect(page()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(requireNetworkPage).toHaveBeenCalledWith("lobby", "network.view");
    expect(shown).not.toHaveBeenCalled();
  });

  it("offers a viewer no log and no console", async () => {
    as("viewer");
    render(await page());
    expect(shown).toHaveBeenCalledTimes(1);
    const props = shown.mock.calls[0][0];
    expect(Object.keys(props).sort()).toEqual(["canReadLog", "networkKey", "tabs", "userId"]);
    expect(props).toMatchObject({ networkKey: "lobby", userId: "u1", canReadLog: false });
    expect(props.tabs).not.toContain("console");
  });

  it("offers a manager the log, and an admin the console as well", async () => {
    as("manager");
    render(await page());
    expect(shown.mock.lastCall![0]).toMatchObject({ canReadLog: true });
    as("admin");
    render(await page());
    expect(shown.mock.lastCall![0].tabs).toContain("console");
  });
});
