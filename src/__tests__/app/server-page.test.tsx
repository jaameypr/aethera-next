import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactElement, ReactNode } from "react";

// The server page loads the host's routing data (domain, whether it routes, its router) and hands the
// address, the route and the host to the client components. P10 of the plan.

const NODE_ID = "65f0000000000000000000a1";
const server = {
  _id: { toString: () => "65f0000000000000000000b1" },
  name: "Survival",
  projectKey: "proj",
  identifier: "survival",
  status: "running",
  runtime: "minecraft",
  version: "1.21",
  modLoader: "paper",
  serverType: "paper",
  port: 25565,
  rconPort: 25575,
  memory: 2048,
  image: "itzg/minecraft-server",
  tag: "stable",
  createdAt: new Date(),
  host: NODE_ID as string | undefined,
  route: { name: "survival", proxy: "paper", why: undefined, routeKey: "secret", modFile: "secret.jar" } as
    | { name: string; proxy?: string; why?: string; routeKey?: string; modFile?: string }
    | undefined,
};

const getServer = vi.hoisted(() => vi.fn());
const routerIsDown = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not found"); } }));
vi.mock("@/lib/auth/guards", () => ({ requireSession: async () => ({ userId: "65f0000000000000000000c1" }) }));
vi.mock("@/lib/services/server.service", () => ({ getServer, routerIsDown }));
vi.mock("@/lib/services/server-access", () => ({
  canAccessServer: async () => true,
  getServerUserContext: async () => ({ isOwner: true, permissions: [] }),
}));
vi.mock("@/lib/db/connection", () => ({ connectDB: async () => undefined }));
vi.mock("@/lib/db/models/user", () => ({ UserModel: {} }));
vi.mock("@/lib/services/project-access", () => ({ resolveProjectRole: async () => "owner" }));
vi.mock("@/lib/nodes/node.service", () => ({
  nodeViews: async () =>
    new Map([[NODE_ID, { name: "berlin", address: "203.0.113.5", reachable: true, removed: false, runner: null }]]),
}));
const routing = vi.hoisted(() => ({ playersDomainOf: vi.fn(), hostRouting: vi.fn() }));
vi.mock("@/lib/routing/routes-sync", () => routing);
vi.mock("@/components/servers/ServerDetailTabs", () => ({ ServerDetailTabs: () => null }));
vi.mock("@/components/servers/move/server-move-context", () => ({ ServerMoveProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/servers/server-address", () => ({ ServerAddress: () => null }));
vi.mock("@/components/layout/page-header", () => ({ PageHeader: () => null }));
vi.mock("@/components/layout/crumbs", () => ({ CrumbLabel: () => null }));
vi.mock("@/lib/hooks/use-server-status", () => ({
  ServerStatusProvider: ({ children }: { children: ReactNode }) => children,
}));

import ServerDetailPage from "@/app/(app)/projects/[key]/servers/[id]/page";
import { ServerDetailTabs } from "@/components/servers/ServerDetailTabs";
import { ServerAddress } from "@/components/servers/server-address";
import { PageHeader } from "@/components/layout/page-header";
import { ServerStatusProvider } from "@/lib/hooks/use-server-status";

/** Every element of a tree (props and children, `description` too) of the given component. */
function find(node: unknown, type: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) find(child, type, out);
  } else if (node && typeof node === "object" && "props" in node) {
    const element = node as ReactElement<Record<string, unknown>>;
    if (element.type === type) out.push(element);
    for (const value of Object.values(element.props)) find(value, type, out);
  }
  return out;
}

async function render() {
  const tree = await ServerDetailPage({ params: Promise.resolve({ key: "proj", id: "65f0000000000000000000b1" }) });
  const tabs = find(tree, ServerDetailTabs)[0]?.props as { server: Record<string, unknown> };
  const address = find(tree, ServerAddress)[0]?.props as Record<string, unknown>;
  expect(find(tree, PageHeader)).toHaveLength(1);
  const providers = find(tree, ServerStatusProvider);
  expect(providers).toHaveLength(1);
  const status = providers[0].props as { serverId: string; initial: Record<string, unknown> };
  return { tabs, address, status };
}

beforeEach(() => {
  server.host = NODE_ID;
  server.route = { name: "survival", proxy: "paper", routeKey: "secret", modFile: "secret.jar" };
  getServer.mockReset().mockResolvedValue(server);
  routerIsDown.mockReset().mockReturnValue(false);
  routing.playersDomainOf.mockReset().mockResolvedValue("node1.mc.example.com");
  routing.hostRouting.mockReset().mockResolvedValue("on");
});

describe("the server page's routing data", () => {
  it("shows a routed server as name.domain without a port, and passes its route and host on", async () => {
    const { tabs, address } = await render();

    expect(address).toMatchObject({ address: "survival.node1.mc.example.com", routed: true, hostName: "berlin", notReachable: false });
    expect(tabs.server.route).toEqual({ name: "survival", proxy: "paper" });
    expect(tabs.server.routingHost).toEqual({
      id: NODE_ID,
      name: "berlin",
      address: "203.0.113.5",
      playersDomain: "node1.mc.example.com",
      routing: "on",
    });
    // Nothing of the route's inner keys reaches the browser.
    expect(JSON.stringify(tabs.server)).not.toContain("secret");
  });

  it("shows an own-port server as the host's address and its port", async () => {
    server.route = undefined;
    server.port = 30001;
    const { tabs, address } = await render();
    server.port = 25565;

    expect(address).toMatchObject({ address: "203.0.113.5:30001", routed: false, notReachable: false });
    expect(tabs.server.route).toBeNull();
  });

  it("marks a running routed server whose host's router is down as not reachable", async () => {
    routerIsDown.mockReturnValue(true);
    const { address, status } = await render();
    expect(routerIsDown).toHaveBeenCalledWith(NODE_ID);
    expect(address.notReachable).toBe(true);
    // The page's one status poll starts from the same: the badge follows its answers.
    expect(status).toEqual({
      serverId: "65f0000000000000000000b1",
      initial: { status: "running", containerStatus: undefined, hostReachable: true, reachable: false },
      children: expect.anything(),
    });
  });

  it("starts the page's status poll as reachable while the router runs", async () => {
    const { status } = await render();
    expect(status.initial).not.toHaveProperty("reachable");
  });

  it("does not mark a stopped server, whatever the router does", async () => {
    routerIsDown.mockReturnValue(true);
    server.status = "stopped";
    const { address } = await render();
    server.status = "running";
    expect(address.notReachable).toBe(false);
  });

  it("asks for the panel's own machine when the server has no node", async () => {
    server.host = undefined;
    routing.hostRouting.mockResolvedValue("off");
    routing.playersDomainOf.mockResolvedValue(null);
    await render();
    expect(routing.playersDomainOf).toHaveBeenCalledWith("local");
    expect(routerIsDown).toHaveBeenCalledWith("local");
  });
});
