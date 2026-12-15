import { describe, it, expect } from "vitest";
import { NETWORK_TABS, networkTabHref, visibleTabs } from "@/lib/networks/tabs";
import { networkPermissionsOf } from "@/lib/networks/permissions";

// The tab registry: what a network's page offers, by role. Tabs that are not
// built yet are hidden for everyone.

describe("the network tabs", () => {
  it("shows a viewer the Services, Players, Nodes and Members tabs", () => {
    expect(visibleTabs(networkPermissionsOf("viewer"))).toEqual(["services", "players", "nodes", "members"]);
  });

  it("shows a manager the Templates as well: the others are not built yet", () => {
    expect(visibleTabs(networkPermissionsOf("manager"))).toEqual(["services", "templates", "players", "nodes", "members"]);
  });

  it("shows an admin and the owner the Console and Settings as well", () => {
    expect(visibleTabs(networkPermissionsOf("admin"))).toEqual(["services", "console", "templates", "players", "nodes", "members", "settings"]);
    expect(visibleTabs(networkPermissionsOf("owner"))).toEqual(["services", "console", "templates", "players", "nodes", "members", "settings"]);
  });

  it("lists the eight tabs in order, the console ready", () => {
    expect(NETWORK_TABS.map((t) => t.id)).toEqual([
      "services", "console", "templates", "players", "backups", "nodes", "members", "settings",
    ]);
    expect(NETWORK_TABS.find((t) => t.id === "console")).toMatchObject({ permission: "network.node-console", ready: true });
    expect(NETWORK_TABS.find((t) => t.id === "templates")).toMatchObject({ permission: "network.templates", ready: true });
    expect(NETWORK_TABS.filter((t) => t.ready).map((t) => t.id)).toEqual(["services", "console", "templates", "players", "nodes", "members", "settings"]);
  });

  it("shows nothing to who holds no permission", () => {
    expect(visibleTabs(new Set())).toEqual([]);
  });

  it("makes the link of a tab", () => {
    expect(networkTabHref("lobby", "nodes")).toBe("/networks/lobby/nodes");
  });
});
