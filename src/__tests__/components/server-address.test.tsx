// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import { ServerAddress } from "@/components/servers/server-address";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

  it("follows the router coming back or going down while the page is open", async () => {
    vi.useFakeTimers();
    let body: unknown = {};
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
    render(<ServerAddress serverId="s1" address="a.b.c" routed hostName="Node 1" notReachable />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.queryByText("Not reachable")).toBeNull();

    body = { reachable: false };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByText("Not reachable")).toBeTruthy();
  });

  it("asks nothing for a server on its own port", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();
    render(<ServerAddress serverId="s1" address="203.0.113.5:30001" routed={false} hostName="" notReachable={false} />);
    vi.advanceTimersByTime(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
