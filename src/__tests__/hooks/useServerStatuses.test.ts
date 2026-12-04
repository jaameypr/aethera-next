// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

import { useServerStatuses } from "@/lib/hooks/use-server-statuses";

/** What the panel currently answers. */
let answer: (() => Promise<Response>) | null = null;
const fetchMock = vi.fn(async () => (answer ? answer() : Response.json({ statuses: {} })));

const answerWith = (statuses: Record<string, string>) => {
  answer = async () => Response.json({ statuses });
};

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** Lets a poll that has been sent finish. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  refresh.mockClear();
  answer = null;
  setVisibility("visible");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const RENDERED = { a: "running", b: "stopped" };

describe("useServerStatuses", () => {
  it("shows what the page was rendered with until the panel has answered", () => {
    answer = () => new Promise(() => {}); // never answers
    const { result } = renderHook(() => useServerStatuses("proj", RENDERED));

    expect(result.current).toEqual(RENDERED);
    expect(fetchMock).toHaveBeenCalledWith("/api/projects/proj/servers/status", {
      cache: "no-store",
    });
  });

  it("follows a server that was stopped since the page was loaded", async () => {
    // The list kept saying "running" until the page was reloaded by hand.
    answerWith({ a: "stopped", b: "stopped" });
    const { result } = renderHook(() => useServerStatuses("proj", RENDERED));

    await settle();

    expect(result.current).toEqual({ a: "stopped", b: "stopped" });
  });

  it("keeps asking every few seconds", async () => {
    answerWith(RENDERED);
    const { result } = renderHook(() => useServerStatuses("proj", RENDERED));
    await settle();

    answerWith({ a: "running", b: "starting" });
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    expect(result.current.b).toBe("starting");
  });

  it("has the page rendered again once per change, so its counts are right too", async () => {
    answerWith({ a: "stopped", b: "stopped" });
    renderHook(() => useServerStatuses("proj", RENDERED));
    await settle();
    expect(refresh).toHaveBeenCalledTimes(1);

    // Same answer on the next polls: nothing new to render.
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("leaves the page alone while nothing differs from what it shows", async () => {
    answerWith(RENDERED);
    renderHook(() => useServerStatuses("proj", RENDERED));

    await act(() => vi.advanceTimersByTimeAsync(15_000));

    expect(refresh).not.toHaveBeenCalled();
  });

  it("notices a server that was added or removed elsewhere", async () => {
    answerWith({ a: "running", b: "stopped", c: "stopped" });
    renderHook(() => useServerStatuses("proj", RENDERED));

    await settle();

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not ask while the tab is in the background, and asks at once when it is back", async () => {
    answerWith(RENDERED);
    renderHook(() => useServerStatuses("proj", RENDERED));
    await settle();
    fetchMock.mockClear();

    act(() => setVisibility("hidden"));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).not.toHaveBeenCalled();

    act(() => setVisibility("visible"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps what it knows when the panel cannot be reached", async () => {
    answerWith({ a: "stopped", b: "stopped" });
    const { result } = renderHook(() => useServerStatuses("proj", RENDERED));
    await settle();

    answer = async () => {
      throw new TypeError("Failed to fetch");
    };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    answer = async () => Response.json({ error: "Unauthorized" }, { status: 401 });
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    expect(result.current).toEqual({ a: "stopped", b: "stopped" });
  });
});
