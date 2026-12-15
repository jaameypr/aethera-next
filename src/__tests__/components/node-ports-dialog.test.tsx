// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import { NodePortsDialog } from "@/components/admin/node-ports-dialog";

// The ports of a CloudNet node: those that stay open have no close button,
// those opened from the panel do; a port is opened with the form, and the
// panel's own reserved ports are refused before it is asked.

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

const NODE = { id: "65f0000000000000000000c1", name: "lobby" };
const FIXED = [
  { port: 22, proto: "tcp", reason: "ssh" },
  { port: 25565, proto: "tcp", reason: "proxy" },
];
const URL_PORTS = `/api/nodes/${NODE.id}/ports`;

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
const calls: { key: string; body?: unknown }[] = [];

beforeEach(() => {
  calls.length = 0;
  routes = {
    [`GET ${URL_PORTS}`]: () => ({ status: 200, body: { opened: [{ port: 25570, proto: "udp" }], fixed: FIXED } }),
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

describe("the ports dialog", () => {
  it("shows the fixed ports without a close button, and the opened ones with one", async () => {
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    const list = await screen.findByRole("list");
    const items = within(list).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining("22/tcpSSH, always open"),
      expect.stringContaining("25565/tcpProxy, always open"),
      expect.stringContaining("25570/udp"),
    ]);
    expect(within(items[0]).queryByRole("button")).toBeNull();
    expect(within(items[1]).queryByRole("button")).toBeNull();
    expect(within(items[2]).getByRole("button", { name: "Close 25570/udp" })).toBeTruthy();
  });

  it("offers no change on the panel's own machine, and says what CloudNet uses there and where the router reaches it", async () => {
    const local = { proxyPort: 44950, servicePorts: [44955, 45954], proxyAddress: "172.17.0.1", outside: [] as number[] };
    routes[`GET ${URL_PORTS}`] = () => ({ status: 200, body: { opened: [], fixed: FIXED, local } });
    const { unmount } = render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    const items = within(await screen.findByRole("list")).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual(["44950Kept for the proxy", "44955–45954Kept for the services"]);
    expect(screen.getByText(/does not touch this machine's firewall/)).toBeTruthy();
    expect(screen.getByText("The router reaches the proxy at 172.17.0.1:44950.")).toBeTruthy();
    expect(screen.queryByText(/always open/)).toBeNull();
    expect(screen.queryByLabelText("Port")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open port/ })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    unmount();

    routes[`GET ${URL_PORTS}`] = () => ({
      status: 200,
      body: { opened: [], fixed: FIXED, local: { ...local, proxyAddress: null, outside: [25570, 25571] } },
    });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    expect((await screen.findByRole("status")).textContent).toMatch(/also listens on 25570, 25571/);
    expect(screen.getByText(/router cannot reach the proxy/)).toBeTruthy();
  });

  it("opens a port, and shows the list the panel answers", async () => {
    routes[`POST ${URL_PORTS}`] = () => ({
      status: 200,
      body: { opened: [{ port: 25570, proto: "udp" }, { port: 25571, proto: "tcp" }], fixed: FIXED },
    });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "25571" } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    await waitFor(() => expect(screen.getByText("25571/tcp")).toBeTruthy());
    expect(calls.find((c) => c.key === `POST ${URL_PORTS}`)?.body).toEqual({ port: 25571, proto: "tcp" });
  });

  it("closes a port it opened", async () => {
    routes[`DELETE ${URL_PORTS}`] = () => ({ status: 200, body: { opened: [], fixed: FIXED } });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close 25570/udp" }));
    await waitFor(() => expect(screen.getByText("No port opened from the panel yet.")).toBeTruthy());
    expect(calls.find((c) => c.key === `DELETE ${URL_PORTS}`)?.body).toEqual({ port: 25570, proto: "udp" });
  });

  it.each([
    ["2812", "This port is kept for SSH, CloudNet or WireGuard."],
    ["1410", "This port is kept for SSH, CloudNet or WireGuard."],
    ["51820", "This port is kept for SSH, CloudNet or WireGuard."],
    ["80", "Use a port from 1024 to 65535."],
    ["70000", "Use a port from 1024 to 65535."],
    ["25a", "Use a port from 1024 to 65535."],
  ])("refuses %s before it asks the panel", async (port, text) => {
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: port } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    expect(screen.getByText(text)).toBeTruthy();
    expect(calls.filter((c) => c.key.startsWith("POST"))).toEqual([]);
  });

  it("shows a refusal by its code's text", async () => {
    routes[`POST ${URL_PORTS}`] = () => ({ status: 409, body: { error: "Port 25565 stays open", code: "FIXED_PORT" } });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "25565" } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    await waitFor(() => expect(screen.getByText("This port is always open on the node.")).toBeTruthy());
  });

  it("names a port that is already open outside the panel", async () => {
    routes[`POST ${URL_PORTS}`] = () => ({
      status: 409,
      body: { error: "25580/tcp is already open outside the panel: …", code: "OPEN_OUTSIDE_PANEL" },
    });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "25580" } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    await waitFor(() =>
      expect(screen.getByText(/This port is already open outside the panel: someone opened it in ufw by hand/)).toBeTruthy(),
    );
  });

  it("says when the outcome is not known, and shows the list the node gave after", async () => {
    routes[`POST ${URL_PORTS}`] = () => ({
      status: 502,
      body: {
        error: "It is not known…",
        code: "TIMEOUT",
        outcome: "unknown",
        ports: { opened: [{ port: 25570, proto: "udp" }, { port: 25580, proto: "tcp" }], fixed: FIXED },
      },
    });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "25580" } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    await waitFor(() => expect(screen.getByText(/It is not known whether the change was made/)).toBeTruthy());
    expect(screen.getByText("25580/tcp")).toBeTruthy();
  });

  it("asks the node again when the outcome is not known and no list came with it", async () => {
    let asked = 0;
    routes[`DELETE ${URL_PORTS}`] = () => ({
      status: 502,
      body: { error: "x", code: "HELPER_UNREACHABLE", outcome: "unknown", ports: null },
    });
    routes[`GET ${URL_PORTS}`] = () => {
      asked++;
      return { status: 200, body: { opened: asked === 1 ? [{ port: 25570, proto: "udp" }] : [], fixed: FIXED } };
    };
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close 25570/udp" }));
    await waitFor(() => expect(asked).toBe(2));
    await waitFor(() => expect(screen.getByText("No port opened from the panel yet.")).toBeTruthy());
  });

  it("keeps saying the outcome is not known when the node cannot be asked again either (B-M-3)", async () => {
    let asked = 0;
    routes[`DELETE ${URL_PORTS}`] = () => ({
      status: 502,
      body: { error: "x", code: "HELPER_UNREACHABLE", outcome: "unknown", ports: null },
    });
    routes[`GET ${URL_PORTS}`] = () => {
      asked++;
      return asked === 1
        ? { status: 200, body: { opened: [{ port: 25570, proto: "udp" }], fixed: FIXED } }
        : { status: 503, body: { error: "The node cannot be reached", code: "HOST_UNREACHABLE" } };
    };
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close 25570/udp" }));
    await waitFor(() => expect(asked).toBe(2));
    await waitFor(() => expect(screen.getByText(/It is not known whether the change was made/)).toBeTruthy());
    expect(screen.queryByText("The node cannot be reached right now.")).toBeNull();
  });

  it("offers to try again when the list could not be read", async () => {
    let asked = 0;
    routes[`GET ${URL_PORTS}`] = () => {
      asked++;
      return asked === 1
        ? { status: 503, body: { error: "The node cannot be reached", code: "HOST_UNREACHABLE" } }
        : { status: 200, body: { opened: [{ port: 25570, proto: "udp" }], fixed: FIXED } };
    };
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText("The node cannot be reached right now.")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("25570/udp")).toBeTruthy());
    expect(asked).toBe(2);
    expect(screen.queryByText("The node cannot be reached right now.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("says when port changes for the node are still under way (S-M3)", async () => {
    routes[`POST ${URL_PORTS}`] = () => ({
      status: 409,
      body: { error: "Port changes for this node are still under way", code: "BUSY" },
    });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "25580" } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    await waitFor(() =>
      expect(screen.getByText("Changes for this node are still under way. Try again in a moment.")).toBeTruthy(),
    );
  });

  it("asks a given url, and the admin url of the node without one", async () => {
    routes["GET /x/ports"] = () => ({ status: 200, body: { opened: [], fixed: FIXED } });
    const { unmount } = render(<NodePortsDialog node={NODE} portsUrl="/x/ports" onClose={() => {}} />);
    await screen.findByRole("list");
    expect(calls.map((c) => c.key)).toEqual(["GET /x/ports"]);
    unmount();
    calls.length = 0;
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    expect(calls.map((c) => c.key)).toEqual([`GET ${URL_PORTS}`]);
  });
});

describe("the ports dialog and the node's line", () => {
  it("ends its read when the dialog closes, so the node's line does not keep it (F6)", async () => {
    const signals: AbortSignal[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return real(input, init);
    }) as unknown as typeof fetch;
    const { rerender } = render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    expect(signals[0]?.aborted).toBe(false);
    rerender(<NodePortsDialog node={null} onClose={() => {}} />);
    expect(signals[0].aborted).toBe(true);
  });

  it.each([
    ["BUSY", "Changes for this node are still under way. Try again in a moment."],
    ["HELPER_BUSY", "The node's firewall helper is still at work on an earlier request, so nothing was changed. Try again in a minute."],
  ])("says %s in its own words, not as an unknown outcome (F4)", async (code, text) => {
    routes[`POST ${URL_PORTS}`] = () => ({ status: 409, body: { error: "x", code } });
    render(<NodePortsDialog node={NODE} onClose={() => {}} />);
    await screen.findByRole("list");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "25580" } });
    fireEvent.click(screen.getByRole("button", { name: /Open port/ }));
    expect(await screen.findByText(text)).toBeTruthy();
  });
});
