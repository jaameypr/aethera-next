// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { NetworkNodesPanel } from "@/components/networks/network-nodes-panel";

// The Nodes tab: everyone who can see the network sees its nodes; adding,
// revoking and ports only for who may (canManage, from the server).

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

beforeEach(() => {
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

afterEach(() => cleanup());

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
});
