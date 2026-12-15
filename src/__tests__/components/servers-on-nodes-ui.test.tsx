// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";

// The pages for servers on nodes: choosing a host, a server whose node
// cannot be reached, a node's settings, and what each host has.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/servers/MetricsCharts", () => ({
  default: () => null,
  useMetricsStream: () => ({ points: [], connected: false }),
}));

const hostsAction = vi.hoisted(() => ({ listHostsAction: vi.fn() }));
vi.mock("@/app/(app)/actions/servers", () => hostsAction);

import { HostPicker, useProjectHosts, type HostChoice } from "@/components/hosts/host-picker";
import { OverviewTab, type ServerPlain } from "@/components/servers/tabs/OverviewTab";
import { NodesPanel } from "@/components/admin/nodes-panel";
import { AdminDashboardClient } from "@/components/admin/admin-dashboard";
import { renderHook } from "@testing-library/react";

const GB = 2 ** 30;
const CAP = (free: number, total: number, cores = 4) => ({
  memory: { total: total * GB, free: free * GB },
  cores,
  disk: { data: { total: 100 * GB, free: 40 * GB }, backup: null },
});

const HOSTS: HostChoice[] = [
  { id: "local", name: null, online: true, address: null, capacity: CAP(8, 16, 8), capacityAt: null, playersDomain: null, routing: "off" },
  { id: "65f0000000000000000000a1", name: "berlin", online: true, address: "mc.example.com", capacity: CAP(2, 4, 2), capacityAt: null, playersDomain: null, routing: "off" },
  { id: "65f0000000000000000000a2", name: "paris", online: false, address: null, capacity: null, capacityAt: null, playersDomain: null, routing: "off" },
];

afterEach(() => cleanup());

describe("choosing a host", () => {
  it("shows each host with what it has, and a node that is offline cannot be chosen", () => {
    const onChange = vi.fn();
    render(<HostPicker hosts={HOSTS} value="local" onChange={onChange} />);
    const [local, berlin, paris] = screen.getAllByTestId("host-choice");
    expect(within(local).getByText("This machine")).toBeTruthy();
    expect(within(local).getByText(/8 GB free of 16 GB/)).toBeTruthy();
    expect(within(local).getByText("CPU cores: 8")).toBeTruthy();
    expect(within(berlin).getByText("Players connect to mc.example.com")).toBeTruthy();
    expect(within(berlin).getByText(/40 GB free of 100 GB/)).toBeTruthy();
    expect(within(paris).getByText("Offline")).toBeTruthy();
    expect(within(paris).getAllByText("not reported yet").length).toBeGreaterThan(0);
    expect(local.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(berlin);
    expect(onChange).toHaveBeenCalledWith("65f0000000000000000000a1");
    expect((paris as HTMLButtonElement).disabled).toBe(true);
  });

  it("lets a blueprint name a node that is offline now", () => {
    render(<HostPicker hosts={HOSTS} value="local" onChange={vi.fn()} allowOffline />);
    expect((screen.getAllByTestId("host-choice")[2] as HTMLButtonElement).disabled).toBe(false);
  });

  it("asks for the hosts only where it is to choose", async () => {
    hostsAction.listHostsAction.mockReset().mockResolvedValue(HOSTS);
    const off = renderHook(() => useProjectHosts("proj", false));
    expect(off.result.current).toBeNull();
    expect(hostsAction.listHostsAction).not.toHaveBeenCalled();
    const on = renderHook(() => useProjectHosts("proj", true));
    await waitFor(() => expect(on.result.current).toEqual(HOSTS));
    expect(hostsAction.listHostsAction).toHaveBeenCalledWith({ projectKey: "proj" });
  });
});

describe("a server whose node cannot be reached", () => {
  const SERVER: ServerPlain = {
    _id: "s1",
    name: "Survival",
    identifier: "survival",
    status: "running",
    runtime: "minecraft",
    version: "1.21.4",
    port: 25565,
    memory: 4096,
    image: "itzg/minecraft-server",
    tag: "java21",
    access: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const live = (status: "running" | "stopped", hostReachable?: boolean) => ({
    status,
    hostReachable,
    begin: vi.fn(() => vi.fn()),
    refresh: vi.fn(),
  });

  it.each([["running"], ["stopped"]] as const)("keeps its %s status and offers no action", (status) => {
    render(<OverviewTab server={SERVER} projectKey="proj" live={live(status, false)} />);
    for (const name of ["Start", "Stop", "Restart"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("offers its actions again when the node is back", () => {
    render(<OverviewTab server={SERVER} projectKey="proj" live={live("running", true)} />);
    expect((screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("whose container could not have its port says so as the create page does", () => {
    render(
      <OverviewTab
        server={{ ...SERVER, containerStatus: "Port already in use" }}
        projectKey="proj"
        live={{ ...live("stopped", true), status: "error" }}
      />,
    );
    expect(screen.getAllByText("This port is already in use. Choose a different port.").length).toBeGreaterThan(0);
  });
});

describe("a newer Minecraft version when a server starts", () => {
  const SERVER: ServerPlain = {
    _id: "s1",
    name: "Survival",
    identifier: "survival",
    status: "stopped",
    runtime: "minecraft",
    version: "1.21.4",
    port: 25565,
    memory: 4096,
    image: "itzg/minecraft-server",
    tag: "java21",
    access: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const live = { status: "stopped" as const, hostReachable: true, begin: vi.fn(() => vi.fn()), refresh: vi.fn() };
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "Newer", code: "VERSION_UPDATE_AVAILABLE", current: "1.21.4", latest: "1.21.5" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    ) as typeof fetch;
  });

  async function askedToUpdate(server: ServerPlain) {
    render(<OverviewTab server={server} projectKey="proj" live={live} />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    return screen.findByRole("button", { name: "Keep current version" });
  }

  it("on this machine may be updated to", async () => {
    await askedToUpdate(SERVER);
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("on a node may be updated to, as on this machine", async () => {
    await askedToUpdate({ ...SERVER, node: { name: "berlin" } });
    expect(screen.getByRole("button", { name: "Update" })).toBeTruthy();
    expect(screen.queryByText(/version update of a server on a node/i)).toBeNull();
  });
});

describe("Admin → Nodes", () => {
  const LOCAL = { id: "local", online: true as const, version: "1.2.3", capacity: CAP(8, 16, 8), serverCount: 3 };
  const NODE = {
    id: "65f0000000000000000000a1",
    name: "berlin",
    state: "active" as const,
    online: true,
    runnerVersion: "1.2.3",
    hostname: "vm-1",
    keyFingerprint: "SHA256:abc",
    capacity: CAP(2, 4, 2),
    capacityAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    enrolledAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    address: null,
    seenAddress: "203.0.113.5",
    allowedProjects: ["proj"],
    serverCount: 2,
  };
  const PROJECTS = [
    { key: "proj", name: "Survival world" },
    { key: "other", name: "Creative" },
  ];
  let patches: unknown[];

  beforeEach(() => {
    patches = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH" && String(input) === `/api/nodes/${NODE.id}`) {
        patches.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return Response.json({ local: LOCAL, nodes: [NODE], setup: { ready: true } });
    }) as unknown as typeof fetch;
  });

  it("shows the servers of each host and which projects may use a node", () => {
    render(
      <NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} projects={PROJECTS} />,
    );
    const [local, berlin] = screen.getAllByTestId("node-row");
    expect(within(local).getByText("Servers: 3")).toBeTruthy();
    expect(within(berlin).getByText("Servers: 2")).toBeTruthy();
    expect(within(berlin).getByText(/No player address set/)).toBeTruthy();
    expect(within(berlin).getByText(/Open to: Survival world/)).toBeTruthy();
  });

  it("sets the players' address from what the runner was seen at, and opens the node to all projects", async () => {
    render(
      <NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} projects={PROJECTS} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Settings berlin" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use 203.0.113.5" }));
    expect((within(dialog).getByLabelText("Player address") as HTMLInputElement).value).toBe("203.0.113.5");
    fireEvent.click(within(dialog).getByRole("radio", { name: "All projects, also new ones" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ address: "203.0.113.5", allowedProjects: null }]));
    expect(toast.success).toHaveBeenCalledWith("Settings of berlin saved");
  });

  it("limits a node to the projects chosen", async () => {
    render(
      <NodesPanel
        initialLocal={LOCAL}
        initialNodes={[{ ...NODE, allowedProjects: null, address: "mc.example.com" }]}
        setup={{ ready: true }}
        projects={PROJECTS}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Settings berlin" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Only the projects chosen here" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Creative/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches).toEqual([{ address: "mc.example.com", allowedProjects: ["other"] }]));
  });
});

describe("Admin → System", () => {
  const DATA = {
    docker: null,
    memory: { total: 16 * GB, free: 8 * GB, used: 8 * GB },
    containers: [],
    containerCount: { total: 0, running: 0 },
  };

  it("shows what each host has once there are nodes", () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    render(
      <AdminDashboardClient
        data={DATA}
        hosts={[
          { id: "local", name: null, online: true, capacity: CAP(8, 16, 8), serverCount: 3 },
          { id: "n1", name: "berlin", online: false, capacity: CAP(2, 4, 2), serverCount: 1 },
        ]}
      />,
    );
    const [local, berlin] = screen.getAllByTestId("host-row");
    expect(within(local).getByText("This machine")).toBeTruthy();
    expect(within(local).getByText("CPU cores: 8")).toBeTruthy();
    expect(within(berlin).getByText("Offline")).toBeTruthy();
    expect(within(berlin).getByText("Servers: 1")).toBeTruthy();
  });

  it("says this machine is switched off, not online, when it takes no servers", () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    render(
      <AdminDashboardClient
        data={DATA}
        hosts={[
          { id: "local", name: null, online: true, switchedOff: true, capacity: CAP(8, 16, 8), serverCount: 0 },
          { id: "n1", name: "berlin", online: true, capacity: CAP(2, 4, 2), serverCount: 1 },
        ]}
      />,
    );
    const [local, berlin] = screen.getAllByTestId("host-row");
    expect(within(local).getByText("Switched off")).toBeTruthy();
    expect(within(local).queryByText("Online")).toBeNull();
    expect(within(berlin).getByText("Online")).toBeTruthy();
  });

  it("is as before without nodes", () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    render(<AdminDashboardClient data={DATA} />);
    expect(screen.queryAllByTestId("host-row")).toEqual([]);
    expect(screen.queryByText("Hosts")).toBeNull();
  });
});
