// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, act } from "@testing-library/react";
import { NetworkNodesPanel } from "@/components/networks/network-nodes-panel";

// The Nodes tab: everyone who can see the network sees its nodes; adding,
// revoking and ports only for who may (canManage, from the server).

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace, refresh: vi.fn(), push: vi.fn() }) }));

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

const NODE_ID = "65f0000000000000000000a1";
const NODE = { id: NODE_ID, name: "lobby-1", state: "active", online: true, cloudnetVersion: "4.0.0-RC17" };

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let calls: { key: string; body?: unknown }[];
let canManage: boolean;

// The switch measures its thumb; jsdom has no observer.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

beforeEach(() => {
  replace.mockReset();
  calls = [];
  canManage = true;
  routes = {
    "GET /api/networks/lobby/nodes": () => ({
      status: 200,
      body: { nodes: [NODE], canManage, setup: { ready: true } },
    }),
    [`GET /api/networks/lobby/nodes/${NODE_ID}/ports`]: () => ({
      status: 200,
      body: { opened: [], fixed: [{ port: 22, proto: "tcp", reason: "ssh" }] },
    }),
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the Nodes tab", () => {
  it("lists the nodes with state and version, and has no controls without canManage", async () => {
    canManage = false;
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    expect(screen.getByText("Online")).toBeTruthy();
    expect(screen.getByText("CloudNet 4.0.0-RC17")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add node/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Ports/ })).toBeNull();
    // Only a node on the panel's machine has a hostname to ask for.
    expect(calls.some((c) => c.key.includes("local-route"))).toBe(false);
  });

  it("adds a node: posts the name and port, and shows the command", async () => {
    routes["POST /api/networks/lobby/nodes"] = () => ({
      status: 201,
      body: {
        nodeId: "65f0000000000000000000b2",
        nodeName: "lobby-2",
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        command: "curl x | sudo bash -s -- --role cloudnet --token abc",
      },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Add node" }));
    fireEvent.change(screen.getByLabelText("Node name"), { target: { value: "lobby-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    const command = await screen.findByTestId("install-command");
    expect(command.textContent).toContain("--role cloudnet --token abc");
    expect(calls.find((c) => c.key === "POST /api/networks/lobby/nodes")?.body).toEqual({
      name: "lobby-2",
      proxyPort: 25565,
    });
  });

  it("makes the command for the panel's own machine once switched, from that machine's port (#64)", async () => {
    routes["GET /api/networks/lobby/nodes"] = () => ({
      status: 200,
      body: { nodes: [], canManage: true, setup: { ready: true }, localPlace: "free" },
    });
    routes["POST /api/networks/lobby/nodes"] = () => ({ status: 409, body: { error: "x", code: "LOCAL_NODE_EXISTS" } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add node" }));
    fireEvent.change(screen.getByLabelText("Node name"), { target: { value: "lobby-2" } });
    const port = screen.getByLabelText("Proxy port") as HTMLInputElement;
    const local = screen.getByRole("switch", { name: "On the panel's machine" });
    fireEvent.click(local);
    expect(port.value).toBe("44950");
    expect(screen.getByText(/Run the command yourself on the machine the panel runs on/)).toBeTruthy();
    expect(screen.getByText(/the ports 44955 to 45954 and the proxy's/)).toBeTruthy();
    expect(screen.getByText(/CloudNet cannot get at the panel, its database/)).toBeTruthy();
    // A port of the services' is not the proxy's there.
    fireEvent.change(port, { target: { value: "45000" } });
    expect((screen.getByRole("button", { name: "Create command" }) as HTMLButtonElement).disabled).toBe(true);
    // A port of the user's own stays when the switch changes; the default follows it.
    fireEvent.change(port, { target: { value: "30000" } });
    fireEvent.click(local);
    expect(port.value).toBe("30000");
    fireEvent.change(port, { target: { value: "25565" } });
    fireEvent.click(local);
    expect(port.value).toBe("44950");
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    await screen.findByText(/A CloudNet node runs on the panel's machine already. Remove it first/);
    expect(calls.find((c) => c.key === "POST /api/networks/lobby/nodes")?.body).toEqual({
      name: "lobby-2",
      proxyPort: 44950,
      local: true,
    });
  });

  it("marks the node on the panel's machine, and offers no second one (#64)", async () => {
    routes["GET /api/networks/lobby/nodes"] = () => ({
      status: 200,
      body: { nodes: [{ ...NODE, local: true }], canManage: true, setup: { ready: true }, localPlace: "taken" },
    });
    routes["GET /api/networks/lobby/local-route"] = () => ({
      status: 200,
      body: {
        route: { reason: null, domain: "mc.example.com", name: "lobby", hostname: "lobby.mc.example.com", proxyProtocol: false, live: true, why: null },
        setup: null,
        canChange: false,
      },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("On the panel's machine");
    // And how players get to it.
    await screen.findByText("lobby.mc.example.com");
    // What stays there when it is revoked has its own words: no ports to close, an uninstall to run.
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby-1" }));
    expect(screen.getByText(/--role cloudnet --uninstall/)).toBeTruthy();
    expect(screen.queryByText(/ports opened from the panel/)).toBeNull();
    expect(calls.some((c) => c.key.endsWith("/ports"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Add node" }));
    expect((screen.getByRole("switch", { name: "On the panel's machine" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/runs on the panel's machine already. There can be one/)).toBeTruthy();
  });

  it("disables adding and says why when the panel is not set up for CloudNet", async () => {
    routes["GET /api/networks/lobby/nodes"] = () => ({
      status: 200,
      body: { nodes: [], canManage: true, setup: { ready: false, reason: "not-https" } },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("The panel's address is not https.");
    expect((screen.getByRole("button", { name: "Add node" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("revokes only after a second click, through the network's route", async () => {
    routes[`POST /api/networks/lobby/nodes/${NODE_ID}/revoke`] = () => ({ status: 200, body: { ok: true } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(screen.getByText("This cannot be undone.")).toBeTruthy();
    expect(calls.some((c) => c.key.endsWith("/revoke"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/networks/lobby/nodes/${NODE_ID}/revoke`)).toBe(true));
  });

  it("opens the ports dialog on the network's own ports route", async () => {
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Ports lobby-1" }));
    await screen.findByText("SSH, always open");
    expect(calls.some((c) => c.key === `GET /api/networks/lobby/nodes/${NODE_ID}/ports`)).toBe(true);
    expect(calls.some((c) => c.key.startsWith("GET /api/nodes/"))).toBe(false);
  });

  it("says a refusal of the revoke in words", async () => {
    routes[`POST /api/networks/lobby/nodes/${NODE_ID}/revoke`] = () => ({
      status: 403,
      body: { error: "Insufficient permissions", code: "FORBIDDEN" },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await screen.findByText("You may not do this.");
  });

  const PENDING = { id: "65f0000000000000000000b2", name: "lobby-2", state: "pending", online: false, cloudnetVersion: null };
  const added = (command: string) => ({
    status: 201,
    body: {
      nodeId: PENDING.id,
      nodeName: "lobby-2",
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      command,
    },
  });

  it("offers a new command for a node that waits for its install, with the same name", async () => {
    routes["GET /api/networks/lobby/nodes"] = () => ({
      status: 200,
      body: { nodes: [NODE, PENDING], canManage, setup: { ready: true } },
    });
    routes["POST /api/networks/lobby/nodes"] = () => added("curl x | sudo bash -s -- --token second");
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-2");
    // Only the node that waits has it.
    expect(screen.queryByRole("button", { name: "New command lobby-1" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New command lobby-2" }));
    expect((screen.getByLabelText("Node name") as HTMLInputElement).value).toBe("lobby-2");
    expect((screen.getByLabelText("Node name") as HTMLInputElement).readOnly).toBe(true);
    fireEvent.change(screen.getByLabelText("Proxy port"), { target: { value: "25570" } });
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    expect((await screen.findByTestId("install-command")).textContent).toContain("--token second");
    expect(calls.find((c) => c.key === "POST /api/networks/lobby/nodes")?.body).toEqual({ name: "lobby-2", proxyPort: 25570 });
  });

  it("offers no new command without canManage", async () => {
    canManage = false;
    routes["GET /api/networks/lobby/nodes"] = () => ({
      status: 200,
      body: { nodes: [PENDING], canManage, setup: { ready: true } },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-2");
    expect(screen.queryByRole("button", { name: /New command/ })).toBeNull();
  });

  it("drops an answer that comes after the dialog was closed, and still learns that a node was added", async () => {
    let release: (() => void) | undefined;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${String(input)}`;
      calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (key === "POST /api/networks/lobby/nodes") {
        await new Promise<void>((resolve) => (release = resolve));
        const { status, body } = added("curl x | sudo bash -s -- --token OLD");
        return { ok: true, status, json: async () => body } as Response;
      }
      const route = routes[key];
      const { status, body } = route ? route() : { status: 404, body: {} };
      return { ok: status < 300, status, json: async () => body } as Response;
    }) as unknown as typeof fetch;
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Add node" }));
    fireEvent.change(screen.getByLabelText("Node name"), { target: { value: "lobby-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Create command" }));
    await waitFor(() => expect(release).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const listed = calls.filter((c) => c.key === "GET /api/networks/lobby/nodes").length;
    await act(async () => release?.());
    // The panel asks for the list again: a node was added.
    await waitFor(() => expect(calls.filter((c) => c.key === "GET /api/networks/lobby/nodes").length).toBe(listed + 1));
    // The old token is nowhere, not even in the dialog opened again.
    fireEvent.click(screen.getByRole("button", { name: "Add node" }));
    expect(screen.queryByTestId("install-command")).toBeNull();
    expect(screen.queryByText(/OLD/)).toBeNull();
    expect((screen.getByLabelText("Node name") as HTMLInputElement).value).toBe("");
  });

  it("goes back to the list when a poll finds the network gone, and says when it cannot refresh", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    routes["GET /api/networks/lobby/nodes"] = () => ({ status: 500, body: {} });
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.getByText("Could not refresh. This is the last list the panel got.")).toBeTruthy();
    expect(screen.getByText("lobby-1")).toBeTruthy();
    routes["GET /api/networks/lobby/nodes"] = () => ({ status: 200, body: { nodes: [NODE], canManage, setup: { ready: true } } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.queryByText(/Could not refresh/)).toBeNull();
    routes["GET /api/networks/lobby/nodes"] = () => ({ status: 404, body: { error: "Network not found", code: "NETWORK_NOT_FOUND" } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(replace).toHaveBeenCalledWith("/networks");
  });

  it("takes the controls away when a poll says the user may not manage any more", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    expect(screen.getByRole("button", { name: "Add node" })).toBeTruthy();
    routes["GET /api/networks/lobby/nodes"] = () => ({ status: 200, body: { nodes: [NODE], canManage: false, setup: { ready: true } } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.queryByRole("button", { name: "Add node" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
  });

  it("goes back to the list when a revoke finds the network gone, and reloads when only the node is", async () => {
    routes[`POST /api/networks/lobby/nodes/${NODE_ID}/revoke`] = () => ({
      status: 404,
      body: { error: "Network not found", code: "NETWORK_NOT_FOUND" },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Revoke lobby-1" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/networks"));
  });
});
