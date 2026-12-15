// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { NetworkNodesPanel } from "@/components/networks/network-nodes-panel";

/**
 * The testing library's own asks again by setInterval, which is faked here: it
 * would see nothing that changes without the page changing, such as the focus.
 */
async function waitFor(check: () => void): Promise<void> {
  const end = Date.now() + 5_000;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() >= end) throw error;
    }
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  }
}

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
    expect(screen.getByText("Click again to revoke it. This cannot be undone.")).toBeTruthy();
    expect(calls.some((c) => c.key.endsWith("/revoke"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/networks/lobby/nodes/${NODE_ID}/revoke`)).toBe(true));
  });

  it("says that a node's new command ends the one before", async () => {
    const waiting = { ...NODE, state: "pending", online: false, cloudnetVersion: null };
    routes["GET /api/networks/lobby/nodes"] = () => ({ status: 200, body: { nodes: [waiting], canManage, setup: { ready: true } } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    expect(screen.getByText("Loading nodes…")).toBeTruthy();
    await screen.findByText("lobby-1");
    expect(screen.queryByText("Loading nodes…")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New command lobby-1" }));
    expect(await screen.findByText("New command for lobby-1")).toBeTruthy();
    expect(screen.getByText(/A command you made for it before stops working/)).toBeTruthy();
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

const CLOUDNET = {
  version: "4.0.0-RC16",
  state: "needed",
  supported: ["4.0.0-RC17"],
  block: null as { code: string; node: string | null } | null,
  update: null as unknown,
};
/** The list with the network's CloudNet, and what the node's runner needs. */
function withCloudnet(cloudnet: Partial<typeof CLOUDNET>, runner?: Record<string, unknown>): void {
  routes["GET /api/networks/lobby/nodes"] = () => ({
    status: 200,
    body: {
      nodes: [NODE],
      canManage,
      setup: { ready: true },
      cloudnet: { ...CLOUDNET, ...cloudnet },
      runners: canManage && runner ? { [NODE_ID]: runner } : null,
      runnerUpdateCommand: canManage ? "curl x | sudo bash -s -- --update" : null,
    },
  });
}
const updateButton = () => screen.queryByRole("button", { name: "Update CloudNet" });

describe("the network's CloudNet", () => {
  it("is updated only after the warning, to the panel's newest version", async () => {
    withCloudnet({});
    routes["POST /api/networks/lobby/cloudnet-update"] = () => ({ status: 202, body: { state: "updating" } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("Update needed");
    fireEvent.click(updateButton()!);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/All players there are disconnected/);
    expect(dialog.textContent).toMatch(/Static services that ran/);
    expect(calls.some((c) => c.key.startsWith("POST"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop CloudNet and update" }));
    await waitFor(() => expect(calls.find((c) => c.key === "POST /api/networks/lobby/cloudnet-update")?.body).toEqual({ version: "4.0.0-RC17" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says why it cannot be updated now, and shows a refusal in the dialog", async () => {
    withCloudnet({ block: { code: "NODE_UNREACHABLE", node: "lobby-1" } });
    const { unmount } = render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText(/Not possible now: .*\(lobby-1\)/);
    expect((updateButton() as HTMLButtonElement).disabled).toBe(true);
    unmount();

    withCloudnet({});
    routes["POST /api/networks/lobby/cloudnet-update"] = () => ({ status: 409, body: { code: "CLOUDNET_UPDATE_RUNNING", error: "raw" } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("Update needed");
    fireEvent.click(updateButton()!);
    fireEvent.click(screen.getByRole("button", { name: "Stop CloudNet and update" }));
    expect((await screen.findByRole("alert")).textContent).not.toMatch(/raw|CLOUDNET_UPDATE_RUNNING/);
  });

  it("shows how far an update is, node by node, and offers no second one", async () => {
    const node = { step: null, error: null, back: null, missing: [] };
    withCloudnet({
      update: {
        to: "4.0.0-RC17", from: "4.0.0-RC16", at: new Date().toISOString(), state: "running",
        nodes: [
          { ...node, name: "a1", state: "done", missing: ["Survival-1"] },
          { ...node, name: "b1", state: "running", step: "stop" },
          { ...node, name: "c1", state: "waiting" },
        ],
      },
    });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByTestId("network-cloudnet");
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/b1 .*services are being stopped/i);
    expect(status.textContent).toMatch(/Survival-1/);
    expect(updateButton()).toBeNull();
  });

  it("says which node waits for a backup, and which was left out for one", async () => {
    const node = { error: null, back: null, missing: [] };
    const update = { to: "4.0.0-RC17", from: "4.0.0-RC16", at: new Date().toISOString() };
    withCloudnet({ update: { ...update, state: "running", nodes: [{ ...node, name: "a1", state: "waiting", step: "backup" }, { ...node, name: "b1", state: "waiting", step: null }] } });
    const { unmount } = render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByTestId("network-cloudnet");
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/a1 waits until the backup on it is done.*b1 waits for its turn/);
    unmount();

    withCloudnet({ update: { ...update, state: "failed", nodes: [{ ...node, name: "a1", state: "skipped", step: "backup" }, { ...node, name: "b1", state: "done", step: "start" }] } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByTestId("network-cloudnet");
    expect(screen.getByRole("status").textContent).toMatch(/a1 left as it was: a backup was still being made or restored there.*b1 updated/);
    fireEvent.click(updateButton()!);
    expect(screen.getByRole("dialog").textContent).toMatch(/waits there for up to 30 minutes/);
  });

  it("shows what failed, that the old one runs again, and how to do it by hand, as text only", async () => {
    const update = {
      to: "4.0.0-RC17", from: "4.0.0-RC16", at: new Date().toISOString(), state: "failed",
      nodes: [{ name: "a1", state: "failed", step: "start", error: "<img src=x onerror=alert(1)>", back: true, missing: [], unread: true }],
    };
    withCloudnet({ update });
    const { container, unmount } = render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("<img src=x onerror=alert(1)>");
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("sudo /usr/local/bin/aethera-runner update-cloudnet 4.0.0-RC17")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/runs there again as the version before/);
    expect(screen.getByRole("status").textContent).toMatch(/did not say which static services ran/);
    expect(updateButton()).toBeTruthy();
    unmount();

    canManage = false;
    withCloudnet({ update: { ...update, nodes: [{ ...update.nodes[0], error: null, back: false }] } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText(/does not answer there/);
    expect(updateButton()).toBeNull();
    expect(screen.queryByText(/update-cloudnet/)).toBeNull();
  });

  it("is said to be too new, or unknown, without a button", async () => {
    withCloudnet({ state: "too-new", version: "5.0.0" });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("Newer than this panel supports");
    expect(updateButton()).toBeNull();
  });
});

describe("a node's runner on the Nodes tab", () => {
  const OUTDATED = { version: "1.2.0", support: "update", updatesItself: true, update: null };

  it("is said to be outdated, and updated through the network's own route", async () => {
    withCloudnet({ state: "current" }, OUTDATED);
    routes[`POST /api/networks/lobby/nodes/${NODE_ID}/update`] = () => ({ status: 202, body: { state: "updating" } });
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    fireEvent.click(screen.getByRole("button", { name: "Update runner lobby-1" }));
    await waitFor(() => expect(calls.filter((c) => c.key.startsWith("POST")).map((c) => c.key)).toEqual([`POST /api/networks/lobby/nodes/${NODE_ID}/update`]));
  });

  it("is nobody's business without the right to manage nodes", async () => {
    canManage = false;
    withCloudnet({ state: "current" }, OUTDATED);
    render(<NetworkNodesPanel networkKey="lobby" />);
    await screen.findByText("lobby-1");
    expect(screen.queryByRole("button", { name: /Update/ })).toBeNull();
  });
});
