// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { CloudnetResidue } from "@/components/admin/cloudnet-residue";

// What stays when a CloudNet node is let go: the ports opened from the panel,
// listed and closed first. A close that fails keeps its own message, the list
// follows what the node answered, a read that fails can be tried again, and a
// read still going when the panel closes is ended.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const NODE = { id: "65f0000000000000000000c1", state: "active", online: true };
const URL_PORTS = `/api/nodes/${NODE.id}/ports`;
const A = { port: 25570, proto: "tcp" };
const B = { port: 25571, proto: "udp" };

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
const signals: AbortSignal[] = [];

beforeEach(() => {
  signals.length = 0;
  routes = {};
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal) signals.push(init.signal);
    const route = routes[`${init?.method ?? "GET"} ${String(input)}`];
    const { status, body } = route ? route(init) : { status: 404, body: {} };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => cleanup());

describe("the residue of a CloudNet node", () => {
  it("keeps the failed port's message when the list cannot be read again, and shows the ports that were closed as closed (F2)", async () => {
    let reads = 0;
    routes[`GET ${URL_PORTS}`] = () => {
      reads++;
      return reads === 1 ? { status: 200, body: { opened: [A, B], fixed: [] } } : { status: 503, body: { code: "HOST_UNREACHABLE" } };
    };
    routes[`DELETE ${URL_PORTS}`] = (init) => {
      const spec = JSON.parse(String(init?.body)) as typeof A;
      return spec.port === A.port
        ? { status: 200, body: { opened: [B], fixed: [] } }
        : { status: 409, body: { error: "x", code: "NOT_OPENED" } };
    };
    render(<CloudnetResidue node={NODE} />);
    fireEvent.click(await screen.findByRole("button", { name: /Close them first/ }));
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText(/Port 25571\/udp was not closed: This port was not opened from the panel/)).toBeTruthy();
    // 25570/tcp was closed: only the other is listed.
    expect(screen.getByText("Opened from the panel: 25571/udp")).toBeTruthy();
  });

  it("offers to try again when the first read fails, and shows the list once it works (F2)", async () => {
    let reads = 0;
    routes[`GET ${URL_PORTS}`] = () => {
      reads++;
      return reads === 1 ? { status: 409, body: { code: "BUSY" } } : { status: 200, body: { opened: [A], fixed: [] } };
    };
    render(<CloudnetResidue node={NODE} />);
    expect(await screen.findByText(/Changes for this node are still under way/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Opened from the panel: 25570/tcp")).toBeTruthy();
    expect(screen.queryByText(/Changes for this node are still under way/)).toBeNull();
  });

  it("does not say an unknown outcome was 'not closed' with a reason that says it is not known (F5)", async () => {
    routes[`GET ${URL_PORTS}`] = () => ({ status: 200, body: { opened: [A], fixed: [] } });
    routes[`DELETE ${URL_PORTS}`] = () => ({
      status: 502,
      body: { error: "x", code: "HELPER_UNREACHABLE", outcome: "unknown", ports: { opened: [A], fixed: [] } },
    });
    render(<CloudnetResidue node={NODE} />);
    fireEvent.click(await screen.findByRole("button", { name: /Close them first/ }));
    expect(await screen.findByText(/It is not known whether port 25570\/tcp was closed/)).toBeTruthy();
    expect(screen.queryByText(/was not closed: It is not known/)).toBeNull();
  });

  it("ends its read when it goes away, so the node's line does not keep it (F6)", async () => {
    routes[`GET ${URL_PORTS}`] = () => ({ status: 200, body: { opened: [], fixed: [] } });
    const { unmount } = render(<CloudnetResidue node={NODE} />);
    await screen.findByText("No port is open from the panel.");
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    unmount();
    expect(signals[0].aborted).toBe(true);
  });

  it("tells the dialog around while it closes ports (F3)", async () => {
    let left = [A];
    routes[`GET ${URL_PORTS}`] = () => ({ status: 200, body: { opened: left, fixed: [] } });
    routes[`DELETE ${URL_PORTS}`] = () => {
      left = [];
      return { status: 200, body: { opened: [], fixed: [] } };
    };
    const seen: boolean[] = [];
    render(<CloudnetResidue node={NODE} onClosingChange={(c) => seen.push(c)} />);
    fireEvent.click(await screen.findByRole("button", { name: /Close them first/ }));
    await screen.findByText("No port is open from the panel.");
    expect(seen).toContain(true);
    expect(seen[seen.length - 1]).toBe(false);
  });
});
