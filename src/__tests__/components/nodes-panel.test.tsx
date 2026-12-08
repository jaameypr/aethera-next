// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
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
    expect(screen.getByText("This cannot be undone.")).toBeTruthy();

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
