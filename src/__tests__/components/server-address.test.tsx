// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ServerAddress } from "@/components/servers/server-address";
import { ServerStatusProvider, useServerStatus } from "@/lib/hooks/use-server-status";

beforeEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** What the tabs of the page do: they read the server's status too. */
function Tabs() {
  const live = useServerStatus("s1", { status: "running" });
  return <span data-testid="tabs-status">{live.status}</span>;
}

describe("the address badge of a server's page", () => {
  it("shows name.domain, and 'Not reachable' with its reason while the router is down", () => {
    render(
      <ServerAddress
        serverId="s1"
        address="survival.node1.mc.example.com"
        routed
        hostName="Node 1"
        notReachable
      />,
    );

    expect(screen.getByText("survival.node1.mc.example.com")).toBeTruthy();
    const badge = screen.getByText("Not reachable");
    expect(badge.getAttribute("title")).toBe("Not reachable: the router of Node 1 is not running.");
  });

  it("shows no such badge while the router runs", () => {
    render(<ServerAddress serverId="s1" address="a.b.c" routed hostName="Node 1" notReachable={false} />);
    expect(screen.queryByText("Not reachable")).toBeNull();
  });

  it("follows the router coming back or going down through the page's one status poll", async () => {
    vi.useFakeTimers();
    let body: unknown = { status: "running", reachable: false };
    const fetchMock = vi.fn(async (_url: string) => Response.json(body));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ServerStatusProvider serverId="s1" initial={{ status: "running", reachable: false }}>
        <ServerAddress serverId="s1" address="a.b.c" routed hostName="Node 1" notReachable />
        <Tabs />
      </ServerStatusProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText("Not reachable")).toBeTruthy();

    body = { status: "running" };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.queryByText("Not reachable")).toBeNull();

    body = { status: "running", reachable: false };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByText("Not reachable")).toBeTruthy();

    // One poller for the page: the badge and the tabs share it. Asked at once and every 5 s.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.every(([url]) => url === "/api/servers/s1/status")).toBe(true);
    expect(screen.getByTestId("tabs-status").textContent).toBe("running");
  });

  it("asks nothing of its own, routed or not", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();
    render(<ServerAddress serverId="s1" address="a.b.c" routed hostName="Node 1" notReachable />);
    render(<ServerAddress serverId="s2" address="203.0.113.5:30001" routed={false} hostName="" notReachable={false} />);
    vi.advanceTimersByTime(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
