// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";
import { useRouterView } from "@/components/admin/use-router-view";

// The router state of a host is asked for again every 15 s, only while the tab is in view.

function Probe({ url }: { url: string | null }) {
  const { view } = useRouterView<{ n: number }>(url);
  return <span data-testid="n">{view ? view.n : "none"}</span>;
}

let visibility: "visible" | "hidden" = "visible";
let count = 0;

beforeEach(() => {
  vi.useFakeTimers();
  count = 0;
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ n: ++count })));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

describe("useRouterView", () => {
  it("asks again every 15 s while the tab is in view", async () => {
    render(<Probe url="/r" />);
    await flush();
    expect(screen.getByTestId("n").textContent).toBe("1");
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.getByTestId("n").textContent).toBe("2");
  });

  it("does not ask while the tab is hidden, and asks at once when it is back", async () => {
    render(<Probe url="/r" />);
    await flush();
    visibility = "hidden";
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(count).toBe(1);
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(count).toBe(2);
  });

  it("asks nothing without a url", async () => {
    render(<Probe url={null} />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
    expect(count).toBe(0);
    expect(screen.getByTestId("n").textContent).toBe("none");
  });
});
