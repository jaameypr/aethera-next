// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import { toast } from "sonner";
import { NodesPanel } from "@/components/admin/nodes-panel";

// Admin → Nodes: the panel's machine first, then the nodes; adding one shows
// its command once and waits for it to come online; revoking asks twice.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const LOCAL = {
  id: "local",
  online: true as const,
  version: "1.2.3",
  capacity: { memory: { total: 16 * 2 ** 30, free: 8 * 2 ** 30 }, cores: 8, disk: { data: { total: 500 * 2 ** 30, free: 200 * 2 ** 30 }, backup: null } },
};
const NODE = {
  id: "65f0000000000000000000a1",
  name: "berlin",
  state: "active" as const,
  online: true,
  runnerVersion: "1.2.3",
  hostname: "vm-1",
  keyFingerprint: "SHA256:abc",
  capacity: { memory: { total: 4 * 2 ** 30, free: 2 * 2 ** 30 }, cores: 2, disk: { data: null, backup: null } },
  capacityAt: new Date().toISOString(),
  lastSeenAt: new Date().toISOString(),
  enrolledAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
};

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  routes = {
    "GET /api/nodes": () => ({ status: 200, body: { local: LOCAL, nodes: [NODE], setup: { ready: true } } }),
    // Asked before a domain is saved: how many servers get a new address.
    "POST /api/admin/routing/preview": () => ({ status: 200, body: { changedAddresses: 0 } }),
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push(key);
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the node list", () => {
  it("shows the panel's machine first, then each node with its state and memory", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    const rows = screen.getAllByTestId("node-row");
    expect(within(rows[0]).getByText("This machine")).toBeTruthy();
    expect(within(rows[0]).getByText("Panel 1.2.3")).toBeTruthy();
    expect(within(rows[1]).getByText("berlin")).toBeTruthy();
    expect(within(rows[1]).getByText("Online")).toBeTruthy();
    expect(within(rows[1]).getByText("Runner 1.2.3")).toBeTruthy();
    expect(within(rows[1]).getByText(/2 GB free of 4 GB/)).toBeTruthy();
  });

  it("shows the panel's machine as switched off, and why, while its servers run on the node there", () => {
    render(<NodesPanel initialLocal={{ ...LOCAL, switchedOff: true }} initialNodes={[NODE]} setup={{ ready: true }} />);
    const row = screen.getAllByTestId("node-row")[0];
    expect(within(row).getByText("This machine")).toBeTruthy();
    expect(within(row).getByText("Switched off")).toBeTruthy();
    expect(within(row).queryByText("Online")).toBeNull();
    expect(within(row).getByText(/takes no servers: they run on the node that runs on it/)).toBeTruthy();
  });

  it("shows the panel's machine online while it takes servers", () => {
    render(<NodesPanel initialLocal={{ ...LOCAL, switchedOff: false }} initialNodes={[NODE]} setup={{ ready: true }} />);
    const row = screen.getAllByTestId("node-row")[0];
    expect(within(row).getByText("Online")).toBeTruthy();
    expect(within(row).queryByText("Switched off")).toBeNull();
  });

  it("shows each node's key fingerprint, to compare with the one the install printed", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    expect(within(screen.getAllByTestId("node-row")[1]).getByText("Key SHA256:abc")).toBeTruthy();
  });

  it("says why no node can be added while the panel is not on https, and points to the tunnel", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: false, reason: "not-https" }} />);
    expect(screen.getByText("The panel's address is not https.")).toBeTruthy();
    expect(screen.getByText(/cloudflared-setup\.sh/)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Add node/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("adding a node", () => {
  it("shows the command once, warns that the runner is root there, and waits until the node is online", async () => {
    let online = false;
    routes["POST /api/nodes"] = () => ({
      status: 201,
      body: {
        nodeId: "65f0000000000000000000b2",
        nodeName: "hamburg",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        command: "curl -fsSL https://panel.example.com/api/nodes/install.sh | sudo sh -s -- --token TOKEN",
      },
    });
    routes["GET /api/nodes/65f0000000000000000000b2"] = () => ({
      status: 200,
      body: { state: online ? "active" : "pending", online },
    });

    render(<NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: true }} pollMs={20} />);
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    expect(screen.getByText(/whatever root can do/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "hamburg" } });
    fireEvent.click(screen.getByRole("button", { name: /Create command/ }));

    await waitFor(() => expect(screen.getByText(/sudo sh -s -- --token TOKEN/)).toBeTruthy());
    expect(screen.getByText(/Waiting for the node to connect/)).toBeTruthy();
    online = true;
    await waitFor(() => expect(screen.getByText("Node hamburg is online.")).toBeTruthy());
  });

  it("does not ask the panel for a name it would refuse", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Berlin Mitte" } });
    expect((screen.getByRole("button", { name: /Create command/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  });
});

describe("revoking a node", () => {
  it("says how many servers are on the node and what becomes of them, before it revokes", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...NODE, serverCount: 3 }]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Revoke berlin/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/Servers on this node: 3\./)).toBeTruthy();
    expect(within(dialog).getByText(/can only be deleted/)).toBeTruthy();
    expect(within(dialog).getByText(/containers stay on that machine/)).toBeTruthy();
  });

  it("asks twice before it revokes", async () => {
    routes["POST /api/nodes/65f0000000000000000000a1/revoke"] = () => ({ status: 200, body: { ok: true } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Revoke berlin/ }));
    expect(screen.getByText("Revoke node berlin?")).toBeTruthy();

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    expect(calls).not.toContain("POST /api/nodes/65f0000000000000000000a1/revoke");
    expect(screen.getByText("Click again to revoke it. This cannot be undone.")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls).toContain("POST /api/nodes/65f0000000000000000000a1/revoke"));
  });
});

describe("a runner that needs an update (design 6.13)", () => {
  const behind = { ...NODE, online: true, connected: true, runnerSupport: "update" as const, updatesItself: true };

  it("says so on the row and over the list, and orders the update", async () => {
    routes["POST /api/nodes/65f0000000000000000000a1/update"] = () => ({ status: 202, body: { state: "running" } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[behind]} setup={{ ready: true }} />);
    const row = screen.getAllByTestId("node-row")[1];
    expect(within(row).getByText("Update available")).toBeTruthy();
    expect(screen.getByTestId("runner-banner").textContent).toContain("Runners on 1 nodes need an update");
    fireEvent.click(within(row).getByRole("button", { name: "Update berlin" }));
    await waitFor(() => expect(calls).toContain("POST /api/nodes/65f0000000000000000000a1/update"));
  });

  it("updates every runner that can be updated from the header", async () => {
    routes["POST /api/nodes/update"] = () => ({ status: 202, body: { started: [NODE.id], skipped: [] } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[behind]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Update all runners" }));
    await waitFor(() => expect(calls).toContain("POST /api/nodes/update"));
  });

  it("names each node update-all left out, and why (review P1)", async () => {
    const { toast } = await import("sonner");
    const second = { ...behind, id: "65f0000000000000000000a2", name: "paris" };
    routes["POST /api/nodes/update"] = () => ({
      status: 202,
      body: {
        started: [],
        skipped: [
          { nodeId: NODE.id, reason: "NODE_BUSY" },
          { nodeId: second.id, reason: "NODE_UNREACHABLE" },
        ],
      },
    });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[behind, second]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Update all runners" }));
    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalled());
    const [title, options] = vi.mocked(toast.error).mock.calls.at(-1)!;
    expect(String(title)).toMatch(/No runner can be updated/);
    const why = String((options as { description?: string } | undefined)?.description);
    expect(why).toContain("berlin: backups or moves run on it");
    expect(why).toContain("paris: offline");
  });

  it("shows the command for a runner from before, which cannot update itself", () => {
    const old = { ...behind, online: false, runnerSupport: "too-old" as const, updatesItself: false };
    render(
      <NodesPanel
        initialLocal={LOCAL}
        initialNodes={[old]}
        setup={{ ready: true }}
        updateCommand="curl -fsSL https://panel.example/api/nodes/install.sh | sudo sh -s -- --update"
      />,
    );
    const row = screen.getAllByTestId("node-row")[1];
    expect(within(row).getByText("Update needed")).toBeTruthy();
    expect(within(row).getByText(/too old for this panel/)).toBeTruthy();
    // Nothing the panel could order: no "update all".
    expect(screen.queryByRole("button", { name: "Update all runners" })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Update berlin" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/sudo sh -s -- --update/)).toBeTruthy();
    expect(calls).not.toContain("POST /api/nodes/65f0000000000000000000a1/update");
  });

  it("says a runner newer than the panel needs the panel updated, and offers no update of the runner", () => {
    const ahead = { ...behind, online: false, runnerSupport: "too-new" as const };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[ahead]} setup={{ ready: true }} />);
    const row = screen.getAllByTestId("node-row")[1];
    expect(within(row).getByText("Newer than this panel")).toBeTruthy();
    expect(screen.getByTestId("runner-banner").textContent).toContain("update the panel first");
    expect(within(row).queryByRole("button", { name: "Update berlin" })).toBeNull();
  });

  it("shows an update under way, and one that failed with its reason", () => {
    const running = { ...behind, update: { state: "running" as const, at: new Date().toISOString(), error: null } };
    const failed = {
      ...behind,
      id: "65f0000000000000000000a2",
      name: "paris",
      update: { state: "failed" as const, at: new Date().toISOString(), error: "The new runner did not reach the panel" },
    };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[running, failed]} setup={{ ready: true }} />);
    const rows = screen.getAllByTestId("node-row");
    expect(within(rows[1]).getByText("Updating…")).toBeTruthy();
    expect((within(rows[1]).getByRole("button", { name: "Update berlin" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(rows[2]).getByTestId("node-update-failed").textContent).toContain(
      "The new runner did not reach the panel",
    );
  });

  it("shows nothing for a runner of the panel's own version", () => {
    render(
      <NodesPanel
        initialLocal={LOCAL}
        initialNodes={[{ ...NODE, connected: true, runnerSupport: "current", updatesItself: true }]}
        setup={{ ready: true }}
      />,
    );
    expect(screen.queryByTestId("runner-banner")).toBeNull();
    expect(screen.queryByRole("button", { name: "Update berlin" })).toBeNull();
  });
});

describe("removing a node", () => {
  const removed = {
    servers: 0,
    backups: 0,
    uninstall: "curl -fsSL https://panel.example/api/nodes/install.sh | sudo sh -s -- --uninstall",
    purge: "curl -fsSL https://panel.example/api/nodes/install.sh | sudo sh -s -- --uninstall --purge",
  };

  it("removes an empty node and shows the commands that uninstall its runner", async () => {
    routes["GET /api/nodes/65f0000000000000000000a1/remove"] = () => ({ status: 200, body: { servers: 0, backups: 0 } });
    let sent: unknown = null;
    routes["POST /api/nodes/65f0000000000000000000a1/remove"] = (init) => {
      sent = JSON.parse(String(init?.body));
      return { status: 200, body: removed };
    };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove berlin" }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByText(/sudo sh -s -- --uninstall --purge/)).toBeTruthy());
    expect(sent).toEqual({ leaveData: false });
    expect(screen.getByText(/sudo sh -s -- --uninstall$/)).toBeTruthy();
  });

  it("removes a node that still holds servers only once their data is left there on purpose", async () => {
    routes["GET /api/nodes/65f0000000000000000000a1/remove"] = () => ({ status: 200, body: { servers: 2, backups: 3 } });
    let sent: unknown = null;
    routes["POST /api/nodes/65f0000000000000000000a1/remove"] = (init) => {
      sent = JSON.parse(String(init?.body));
      return { status: 200, body: { ...removed, servers: 2, backups: 3 } };
    };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove berlin" }));
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText(/2 servers and 3 backups/)).toBeTruthy());
    const confirm = within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(sent).toEqual({ leaveData: true }));
  });
});

describe("a node's players' domain and its router", () => {
  const ROUTED = { ...NODE, address: "203.0.113.5", playersDomain: "node1.mc.example.com" };
  const state = (over: Record<string, unknown> = {}) => ({
    router: "running",
    current: true,
    startedAt: 1,
    detail: null,
    routes: [
      { name: "a", live: true },
      { name: "b", live: true },
      { name: "c", live: true },
    ],
    networks: 1,
    ...over,
  });
  const view = (over: Record<string, unknown> = {}, routing = "on", online = true) => ({
    domain: "node1.mc.example.com",
    routing,
    online,
    state: state(over),
  });
  const routerRoute = (v: unknown) => ({ [`GET /api/nodes/${NODE.id}/router`]: () => ({ status: 200, body: v }) });
  const openSettings = async () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[ROUTED]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Settings berlin" }));
    return screen.findByLabelText("Players' domain");
  };

  it("saves a players' domain and shows the DNS record with the node's address", async () => {
    routes["POST /api/admin/routing/preview"] = () => ({ status: 200, body: { changedAddresses: 2 } });
    routes[`PATCH /api/nodes/${NODE.id}`] = () => ({ status: 200, body: { changedAddresses: 2 } });
    routes["POST /api/admin/routing/dns-check"] = () => ({
      status: 200,
      body: { result: "ok", name: "aethera-check-1234abcd.node2.mc.example.com", ips: ["203.0.113.5"] },
    });
    const field = await openSettings();
    fireEvent.change(field, { target: { value: "node2.mc.example.com" } });
    expect(screen.getByText(/\*\.node2\.mc\.example\.com\s+A\s+203\.0\.113\.5/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save domain" }));
    // Asked first, for this node: the admin confirms the new addresses before anything is saved.
    await screen.findByText("2 servers get a new address, and the old ones stop working. Change the domain?");
    const preview = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([url]) => String(url) === "/api/admin/routing/preview",
    );
    expect(JSON.parse((preview![1] as RequestInit).body as string)).toEqual({ host: NODE.id, playersDomain: "node2.mc.example.com" });
    expect(calls).not.toContain(`PATCH /api/nodes/${NODE.id}`);
    fireEvent.click(screen.getByRole("button", { name: "Change domain" }));
    await waitFor(() => expect(screen.getByText(/The record works: aethera-check-1234abcd/)).toBeTruthy());
    const patch = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
    );
    expect(JSON.parse((patch![1] as RequestInit).body as string)).toEqual({ playersDomain: "node2.mc.example.com" });
    const { toast } = await import("sonner");
    expect(toast.message).toHaveBeenCalledWith("2 servers get a new address. The old ones stop working.");
    // The warning stays on the page after the toast is gone.
    expect(screen.getByTestId("addresses-change").textContent).toBe("2 servers get a new address. The old ones stop working.");
  });

  it("shows an AAAA record for an IPv6 address and a CNAME for a name", async () => {
    for (const [address, record] of [
      ["2001:db8::1", /\*\.node2\.mc\.example\.com\s+AAAA\s+2001:db8::1/],
      ["play.example.net", /\*\.node2\.mc\.example\.com\s+CNAME\s+play\.example\.net/],
    ] as const) {
      const { unmount } = render(
        <NodesPanel initialLocal={LOCAL} initialNodes={[{ ...ROUTED, address }]} setup={{ ready: true }} />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Settings berlin" }));
      fireEvent.change(await screen.findByLabelText("Players' domain"), { target: { value: "node2.mc.example.com" } });
      expect(screen.getByText(record)).toBeTruthy();
      cleanup();
      unmount();
    }
  });

  it("says each refusal in its own words", async () => {
    const field = await openSettings();
    const refuse = async (code: string, extra: Record<string, unknown>, text: RegExp) => {
      routes[`PATCH /api/nodes/${NODE.id}`] = () => ({ status: 409, body: { error: "server text", code, ...extra } });
      fireEvent.change(field, { target: { value: `${code.toLowerCase()}.example.com` } });
      fireEvent.click(screen.getByRole("button", { name: "Save domain" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(text));
    };
    await refuse("DOMAIN_IDN", {}, /xn-- form/);
    await refuse("DOMAIN_TAKEN", {}, /Another host uses this domain/);
    await refuse("ROUTING_NEEDS_UPDATE", {}, /Routing needs a newer runner on this node\. Update the runner first\./);
    await refuse("ROUTED_SERVERS", { count: 2 }, /2 servers on this node are reached by name/);
    await refuse("PORT_IN_USE", {}, /that a move may bring back, has port 25565 of its own\. Set the domain once its move has ended\./);
  });

  it("shows the four DNS hints", async () => {
    const field = await openSettings();
    const hint = async (body: unknown, text: RegExp) => {
      routes["POST /api/admin/routing/dns-check"] = () => ({ status: 200, body });
      routes[`PATCH /api/nodes/${NODE.id}`] = () => ({ status: 200, body: { changedAddresses: 0 } });
      fireEvent.change(field, { target: { value: `x${Math.random().toString(36).slice(2, 6)}.example.com` } });
      fireEvent.click(screen.getByRole("button", { name: "Save domain" }));
      await waitFor(() => expect(screen.getByTestId("dns-hint").textContent).toMatch(text));
    };
    await hint({ result: "elsewhere", name: "n.d", ips: ["198.51.100.9"] }, /n\.d points to 198\.51\.100\.9, not to this node \(203\.0\.113\.5\)/);
    await hint({ result: "unresolved", name: "n.d", ips: [] }, /n\.d does not resolve yet/);
    await hint({ result: "failed", name: "n.d", ips: [] }, /The DNS lookup failed; saving works anyway\./);
    await hint({ result: "ok", name: "n.d", ips: ["203.0.113.5"] }, /The record works: n\.d points to 203\.0\.113\.5/);
  });

  it("shows the router's state, its log lines and the update note", async () => {
    routes = { ...routes, ...routerRoute(view({ current: false })) };
    const { unmount } = render(<NodesPanel initialLocal={LOCAL} initialNodes={[ROUTED]} setup={{ ready: true }} />);
    await screen.findByText("Router runs · 3 addresses");
    expect(screen.getByText("A router update is ready.")).toBeTruthy();
    unmount();

    routes = { ...routes, ...routerRoute(view({ router: "waiting-port", detail: "docker-proxy" })) };
    const waiting = render(<NodesPanel initialLocal={LOCAL} initialNodes={[ROUTED]} setup={{ ready: true }} />);
    await screen.findByText("Router waits: port 25565 is in use (another program).");
    expect(screen.getByText("docker-proxy").closest("details")).not.toBeNull();
    waiting.unmount();

    routes = { ...routes, ...routerRoute(view({ router: "restarting", detail: "boom line 1\nboom line 2" })) };
    const restarting = render(<NodesPanel initialLocal={LOCAL} initialNodes={[ROUTED]} setup={{ ready: true }} />);
    await screen.findByText("Router keeps restarting.");
    expect(screen.getByText(/boom line 2/)).toBeTruthy();
    restarting.unmount();

    routes = { ...routes, ...routerRoute(view({}, "on", false)) };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...ROUTED, online: false }]} setup={{ ready: true }} />);
    await screen.findByText("Router state unknown: the node is offline.");
  });

  it("asks before restarting the router and then restarts it", async () => {
    routes = { ...routes, ...routerRoute(view()) };
    routes[`POST /api/nodes/${NODE.id}/router/restart`] = () => ({ status: 200, body: { state: state() } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[ROUTED]} setup={{ ready: true }} />);
    await screen.findByText("Router runs · 3 addresses");
    fireEvent.click(screen.getByRole("button", { name: "Restart router" }));
    expect(screen.getByText("Every player on berlin is disconnected for a moment and can join again right after.")).toBeTruthy();
    expect(calls.filter((c) => c.includes("restart"))).toHaveLength(0);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restart router" }));
    await waitFor(() => expect(calls.filter((c) => c.includes("restart"))).toHaveLength(1));
  });
});

const CN_NODE = {
  ...NODE,
  id: "65f0000000000000000000c1",
  name: "lobby",
  role: "cloudnet" as const,
  network: { id: "65f0000000000000000000d1", name: "Main", key: "main" },
  cloudnetVersion: "4.0.0-RC17",
  runnerSupport: "update" as const,
  updatesItself: true,
  connected: true,
};

describe("a CloudNet node in the list", () => {
  it("has the update of its runner, ordered from here, alone and with all the others", async () => {
    routes["GET /api/nodes"] = () => ({ status: 200, body: { local: LOCAL, nodes: [CN_NODE], setup: { ready: true } } });
    routes[`POST /api/nodes/${CN_NODE.id}/update`] = () => ({ status: 202, body: { state: "updating" } });
    routes["POST /api/nodes/update"] = () => ({
      status: 202,
      body: { started: [], skipped: [{ nodeId: CN_NODE.id, reason: "NO_CLOUDNET_RUNNER" }] },
    });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} updateCommand="curl … --update" />);
    expect(screen.getByText("Update available")).toBeTruthy();
    // Counted with the runners "update all" covers.
    expect(screen.getByTestId("runner-banner").textContent).toContain("Runners on 1 nodes need an update");
    fireEvent.click(screen.getByRole("button", { name: "Update lobby" }));
    await waitFor(() => expect(calls).toContain(`POST /api/nodes/${CN_NODE.id}/update`));
    // Ordered, not shown as a command to run on the node.
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Update all runners" }));
    await waitFor(() => expect(calls).toContain("POST /api/nodes/update"));
  });

  it("says that its runner is newer than the panel, and offers no update, which would be refused", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...CN_NODE, online: true, runnerSupport: "newer" as const }]} setup={{ ready: true }} />);
    const row = screen.getAllByTestId("node-row")[1];
    expect(within(row).getByText("Newer than this panel")).toBeTruthy();
    expect(within(row).getByText(/The node keeps working/)).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Update lobby" })).toBeNull();
    // It gets work as before: nothing is wrong, and nothing waits.
    expect(screen.queryByTestId("runner-banner")).toBeNull();
    expect(screen.queryByRole("button", { name: "Update all runners" })).toBeNull();
    expect((within(row).getByRole("button", { name: "Restart CloudNet lobby" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows after a failed update the command that updates it by hand, a CloudNet node's and not a servers node's", () => {
    const update = { state: "failed" as const, at: new Date().toISOString(), error: "The new runner had no session" };
    render(
      <NodesPanel
        initialLocal={LOCAL}
        initialNodes={[
          { ...NODE, role: "servers" as const, update },
          { ...CN_NODE, update },
          { ...CN_NODE, id: "65f0000000000000000000c2", name: "fine" },
        ]}
        setup={{ ready: true }}
        updateCommand="curl … --update"
        cloudnetUpdateCommand="curl … --role cloudnet --update"
      />,
    );
    const [, servers, failed, fine] = screen.getAllByTestId("node-row");
    expect(within(failed).getByTestId("node-update-failed").textContent).toContain("The new runner had no session");
    expect(within(failed).getByText(/run this on the node as root/)).toBeTruthy();
    expect(within(failed).getByText("curl … --role cloudnet --update")).toBeTruthy();
    expect(within(servers).getByTestId("node-update-failed")).toBeTruthy();
    for (const row of [servers, fine]) expect(within(row).queryByText(/--update/)).toBeNull();
  });

  it("shows its role, its CloudNet version and network, Ports… and the restart, and none of a servers node's actions", () => {
    render(
      <NodesPanel
        initialLocal={LOCAL}
        initialNodes={[{ ...NODE, role: "servers" as const }, CN_NODE]}
        setup={{ ready: true }}
        updateCommand="curl … --update"
      />,
    );
    const rows = screen.getAllByTestId("node-row");
    const cn = rows[2];
    expect(within(cn).getByText("CloudNet")).toBeTruthy();
    expect(within(cn).getByText(/CloudNet 4\.0\.0-RC17/)).toBeTruthy();
    expect(within(cn).getByText(/Network Main/)).toBeTruthy();
    expect(within(cn).getByRole("button", { name: "Ports… lobby" })).toBeTruthy();
    expect(within(cn).getByRole("button", { name: "Restart CloudNet lobby" })).toBeTruthy();
    expect(within(cn).getByRole("button", { name: "Update lobby" })).toBeTruthy();
    expect(within(cn).queryByRole("button", { name: /Settings/ })).toBeNull();
    expect(within(cn).queryByRole("button", { name: /Empty/ })).toBeNull();
    // No hardening badge and no firewall line: both are about a servers node's containers and sync.
    expect(within(cn).queryByText(/harden/i)).toBeNull();
    expect(calls).not.toContain(`GET /api/nodes/${CN_NODE.id}/firewall`);
    // Revoke and remove stay.
    expect(within(cn).getByRole("button", { name: "Revoke lobby" })).toBeTruthy();
    expect(within(cn).getByRole("button", { name: "Remove lobby" })).toBeTruthy();
    // The servers node shows its role too, and keeps its actions.
    expect(within(rows[1]).getByText("Servers")).toBeTruthy();
    expect(within(rows[1]).getByRole("button", { name: /Settings berlin/ })).toBeTruthy();
  });

  it("is marked when it runs on the panel's machine, with its ports and its memory (#64)", () => {
    const here = { ...CN_NODE, local: { proxyPort: 44950, servicePorts: [44955, 45954] as [number, number], memoryMaxMb: 4096 } };
    const { unmount } = render(<NodesPanel initialLocal={LOCAL} initialNodes={[here]} setup={{ ready: true }} />);
    const row = screen.getAllByTestId("node-row").at(-1)!;
    expect(within(row).getByText("On the panel's machine")).toBeTruthy();
    expect(within(row).getByText("Proxy on port 44950, services on 44955 to 45954, at most 4 GB of memory")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Revoke lobby" }));
    expect(within(screen.getByRole("dialog")).getByText(/--role cloudnet --uninstall/)).toBeTruthy();
    expect(calls.filter((c) => c.endsWith("/ports"))).toEqual([]);
    unmount();
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...CN_NODE, local: null }]} setup={{ ready: true }} />);
    expect(screen.queryByText("On the panel's machine")).toBeNull();
  });

  it("asks before it restarts CloudNet, then orders the restart", async () => {
    routes[`POST /api/nodes/${CN_NODE.id}/cloudnet/restart`] = () => ({ status: 200, body: { state: "restarting" } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart CloudNet lobby" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/Players on them are disconnected/)).toBeTruthy();
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: /Restart CloudNet/ }));
    await waitFor(() => expect(calls).toContain(`POST /api/nodes/${CN_NODE.id}/cloudnet/restart`));
  });

  it("opens the ports dialog", async () => {
    routes[`GET /api/nodes/${CN_NODE.id}/ports`] = () => ({ status: 200, body: { opened: [], fixed: [] } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Ports… lobby" }));
    await waitFor(() => expect(calls).toContain(`GET /api/nodes/${CN_NODE.id}/ports`));
    expect(screen.getByText("Open ports")).toBeTruthy();
  });

  it("says on revoke that CloudNet keeps running and its ports stay open, and offers to close them first (S-M5)", async () => {
    const ports = `/api/nodes/${CN_NODE.id}/ports`;
    let opened = [
      { port: 25570, proto: "tcp" },
      { port: 25571, proto: "udp" },
    ];
    const closed: unknown[] = [];
    routes[`GET ${ports}`] = () => ({ status: 200, body: { opened, fixed: [] } });
    routes[`DELETE ${ports}`] = (init) => {
      const spec = JSON.parse(String(init?.body)) as { port: number; proto: string };
      closed.push(spec);
      opened = opened.filter((p) => p.port !== spec.port);
      return { status: 200, body: { opened, fixed: [] } };
    };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/CloudNet keeps running on the machine, and the ports opened from the panel stay open/)).toBeTruthy();
    // A servers node's text is not a CloudNet node's (B-M-2).
    expect(within(dialog).queryByText(/A server that was being moved to this node/)).toBeNull();
    await waitFor(() => expect(within(dialog).getByText("Opened from the panel: 25570/tcp, 25571/udp")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: /Close them first/ }));
    await waitFor(() => expect(within(dialog).getByText("No port is open from the panel.")).toBeTruthy());
    expect(closed).toEqual([
      { port: 25570, proto: "tcp" },
      { port: 25571, proto: "udp" },
    ]);
    expect(calls).not.toContain(`POST /api/nodes/${CN_NODE.id}/revoke`);
  });

  it("keeps Revoke off while the ports are being closed, and on again after (F3)", async () => {
    const ports = `/api/nodes/${CN_NODE.id}/ports`;
    let finish!: () => void;
    routes[`GET ${ports}`] = () => ({ status: 200, body: { opened: [{ port: 25570, proto: "tcp" }], fixed: [] } });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${String(input)}`;
      calls.push(key);
      if (key === `DELETE ${ports}`) {
        await new Promise<void>((resolve) => (finish = resolve));
        return { ok: true, status: 200, json: async () => ({ opened: [], fixed: [] }) } as Response;
      }
      const route = routes[key];
      const { status, body } = route ? route(init) : { status: 404, body: {} };
      return { ok: status < 300, status, json: async () => body } as Response;
    }) as unknown as typeof fetch;
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby" }));
    const dialog = screen.getByRole("dialog");
    const revoke = within(dialog).getByRole("button", { name: "Revoke" }) as HTMLButtonElement;
    fireEvent.click(await within(dialog).findByRole("button", { name: /Close them first/ }));
    await waitFor(() => expect(revoke.disabled).toBe(true));
    finish();
    await waitFor(() => expect(revoke.disabled).toBe(false));
  });

  it("says nothing of CloudNet running on a pending CloudNet node's revoke: it may never have been installed (F5)", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...CN_NODE, state: "pending" as const, online: false, connected: false }]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByText(/CloudNet keeps running/)).toBeNull();
    expect(calls.filter((c) => c.endsWith("/ports"))).toEqual([]);
  });

  it.each(["BUSY", "HELPER_BUSY"])("says a restart refused for the node's line (%s) as such, in the user's language (F5)", async (code) => {
    routes[`POST /api/nodes/${CN_NODE.id}/cloudnet/restart`] = () => ({
      status: 409,
      body: { error: "Port changes for this node are still under way", code },
    });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart CloudNet lobby" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /Restart CloudNet/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Changes for this node are still under way. Try again in a moment."));
  });

  it("does not ask an offline CloudNet node for its ports on revoke, and says so", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...CN_NODE, online: false, connected: false }]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/the ports opened from the panel stay open in its firewall/)).toBeTruthy();
    expect(within(dialog).getByText("The node is offline, so its ports cannot be read now.")).toBeTruthy();
    expect(calls.filter((c) => c.endsWith("/ports"))).toEqual([]);
  });

  it("keeps a servers node's revoke text for a servers node (B-M-2)", () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Revoke berlin/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/A server that was being moved to this node/)).toBeTruthy();
    expect(within(dialog).queryByText(/CloudNet keeps running/)).toBeNull();
  });

  it("is not a target to empty a host to", () => {
    render(
      <NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />,
    );
    // The panel's machine has no node to move its servers to.
    const empty = screen.getByRole("button", { name: /Empty this host This machine/ }) as HTMLButtonElement;
    expect(empty.disabled).toBe(true);
  });
});

describe("adding a node from the list (#57)", () => {
  it("offers no role and no network: a CloudNet node is added from its network's Nodes tab", async () => {
    let posted: unknown = null;
    routes["POST /api/nodes"] = (init) => {
      posted = JSON.parse(String(init?.body));
      return {
        status: 201,
        body: { nodeId: "x", nodeName: "hamburg", expiresAt: new Date(Date.now() + 60_000).toISOString(), command: "c" },
      };
    };
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByLabelText(/CloudNet/)).toBeNull();
    expect(within(dialog).queryByText("What runs on this node?")).toBeNull();
    expect(within(dialog).queryByLabelText("Network")).toBeNull();
    expect(within(dialog).queryByLabelText("Proxy port")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "hamburg" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create command/ }));
    await waitFor(() => expect(posted).toEqual({ name: "hamburg" }));
    // A CloudNet node in the list keeps its ports and its restart.
    const cn = screen.getAllByTestId("node-row")[1];
    expect(within(cn).getByRole("button", { name: "Ports… lobby" })).toBeTruthy();
    expect(within(cn).getByRole("button", { name: "Restart CloudNet lobby" })).toBeTruthy();
  });

  it("cannot be opened while the panel cannot add servers nodes", () => {
    render(
      <NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: false, reason: "no-runner-image" }} />,
    );
    expect((screen.getByRole("button", { name: /Add node/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says a pending CloudNet node of the same name in the user's words", async () => {
    routes["POST /api/nodes"] = () => ({
      status: 409,
      body: { error: "A node of this name waits for its install as a cloudnet node: remove it first", code: "WAITING_OTHER_ROLE" },
    });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "lobby" } });
    fireEvent.click(screen.getByRole("button", { name: /Create command/ }));
    await waitFor(() =>
      expect(screen.getByText(/To change its role, remove it in the list first, then add it again\./)).toBeTruthy(),
    );
  });

  it("says what to do when the command ran out", async () => {
    routes["POST /api/nodes"] = () => ({
      status: 201,
      body: { nodeId: "65f0000000000000000000b2", nodeName: "hamburg", expiresAt: new Date(Date.now() - 1).toISOString(), command: "c" },
    });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: true }} pollMs={20} />);
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "hamburg" } });
    fireEvent.click(screen.getByRole("button", { name: /Create command/ }));
    await waitFor(() =>
      expect(screen.getByText(/open “Add node” again with the same name, and you get a new command for it/)).toBeTruthy(),
    );
  });
});

describe("removing a CloudNet node", () => {
  it("shows the CloudNet uninstall's commands", async () => {
    const base = `/api/nodes/${CN_NODE.id}/remove`;
    routes[`GET ${base}`] = () => ({ status: 200, body: { servers: 0, backups: 0 } });
    routes[`GET /api/nodes/${CN_NODE.id}/ports`] = () => ({ status: 200, body: { opened: [], fixed: [] } });
    routes[`POST ${base}`] = () => ({
      status: 200,
      body: { servers: 0, backups: 0, uninstall: "x --role cloudnet --uninstall", purge: "x --role cloudnet --uninstall --purge" },
    });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove lobby" }));
    const dialog = screen.getByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByText("x --role cloudnet --uninstall")).toBeTruthy());
    expect(screen.getByText("x --role cloudnet --uninstall --purge")).toBeTruthy();
  });

  it("says before removal that CloudNet keeps running and lists the ports opened from the panel, to close first (S-M5)", async () => {
    const ports = `/api/nodes/${CN_NODE.id}/ports`;
    routes[`GET /api/nodes/${CN_NODE.id}/remove`] = () => ({ status: 200, body: { servers: 0, backups: 0 } });
    routes[`GET ${ports}`] = () => ({ status: 200, body: { opened: [{ port: 25570, proto: "tcp" }], fixed: [] } });
    routes[`DELETE ${ports}`] = () => ({ status: 409, body: { error: "Port changes for this node are still under way", code: "BUSY" } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove lobby" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/CloudNet keeps running on the machine/)).toBeTruthy();
    await waitFor(() => expect(within(dialog).getByText("Opened from the panel: 25570/tcp")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: /Close them first/ }));
    // A port that was not closed is named, with why, in the user's words.
    await waitFor(() =>
      expect(
        within(dialog).getByText(
          "Port 25570/tcp was not closed: Changes for this node are still under way. Try again in a moment.",
        ),
      ).toBeTruthy(),
    );
    expect(calls.filter((c) => c === `POST /api/nodes/${CN_NODE.id}/remove`)).toEqual([]);
  });

  it("says how many backups of static services are on a CloudNet node, and asks before they are left there", async () => {
    routes[`GET /api/nodes/${CN_NODE.id}/remove`] = () => ({ status: 200, body: { servers: 0, backups: 7 } });
    routes[`GET /api/nodes/${CN_NODE.id}/ports`] = () => ({ status: 200, body: { opened: [], fixed: [] } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[CN_NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove lobby" }));
    const dialog = screen.getByRole("dialog");
    expect((await within(dialog).findByText(/Backups of static services on this node: 7/)).textContent).toContain("Download");
    const remove = within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    await waitFor(() => expect(remove.disabled).toBe(false));
  });

  it("says nothing of CloudNet when a servers node is removed", async () => {
    routes[`GET /api/nodes/${NODE.id}/remove`] = () => ({ status: 200, body: { servers: 0, backups: 0 } });
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /Remove berlin/ }));
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false));
    expect(within(dialog).queryByText(/CloudNet keeps running/)).toBeNull();
    expect(calls.filter((c) => c.endsWith("/ports"))).toEqual([]);
  });
});

describe("a node's firewall", () => {
  const firewallRoute = (body: unknown) => ({ [`GET /api/nodes/${NODE.id}/firewall`]: () => ({ status: 200, body }) });
  const ON = {
    on: true,
    ports: [{ port: 25565, proto: "tcp" }],
    sshPorts: [22],
    appliedAt: "2026-12-13T10:00:00Z",
    error: "ufw said no",
  };

  it("shows the firewall line of an active node, and nothing while the answer is null", async () => {
    routes = { ...routes, ...firewallRoute({ state: ON }) };
    const { unmount } = render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    await screen.findByText("Firewall: on — open: 22/tcp, 25565/tcp");
    expect(screen.getByText("The firewall's last change failed: ufw said no")).toBeTruthy();
    unmount();

    routes = { ...routes, ...firewallRoute({ state: null }) };
    calls.length = 0;
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[NODE]} setup={{ ready: true }} />);
    await waitFor(() => expect(calls).toContain(`GET /api/nodes/${NODE.id}/firewall`));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByText(/Firewall:/)).toBeNull();
    cleanup();

    // A node that is not active is not asked.
    calls.length = 0;
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[{ ...NODE, state: "pending" as const }]} setup={{ ready: true }} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(calls).not.toContain(`GET /api/nodes/${NODE.id}/firewall`);
  });
});
