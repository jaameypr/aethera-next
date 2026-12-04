// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, renderHook, act, cleanup } from "@testing-library/react";
import type { ReactNode } from "react";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

// A real English `t` without the full LocaleProvider stack.
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return {
    useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }),
  };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { useServerStatus } from "@/lib/hooks/use-server-status";

/** What the panel currently reports for the server. */
let reported: { status: string; containerStatus?: string } = { status: "stopped" };

/** Lets a status request that has been sent finish. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
/** Lets the next poll happen (the slowest interval is 5 s). */
const nextPoll = () => act(() => vi.advanceTimersByTimeAsync(5_000));

/** Which mob, if any, a notification was raised with. */
function mobOf(options: { icon?: ReactNode } | undefined): string | null {
  if (!options?.icon) return null;
  const { container } = render(<>{options.icon}</>);
  return container.querySelector("[data-mob]")?.getAttribute("data-mob") ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
  reported = { status: "stopped" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(reported)),
  );
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a server that has come up", () => {
  it("is announced once, with the sheep", async () => {
    reported = { status: "starting" };
    renderHook(() => useServerStatus("s1", { status: "starting" }));
    await settle();
    expect(toast.success).not.toHaveBeenCalled();

    reported = { status: "running" };
    await nextPoll();

    expect(toast.success).toHaveBeenCalledTimes(1);
    const [message, options] = toast.success.mock.calls[0];
    expect(message).toBe("Server is online");
    expect(mobOf(options)).toBe("sheep");

    // Still running on the polls that follow: nothing more to say.
    await nextPoll();
    await nextPoll();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("is announced when the start was quicker than the polling", async () => {
    // Stopped on one poll, running on the next: "starting" was never seen.
    renderHook(() => useServerStatus("s1", { status: "stopped" }));
    await settle();

    reported = { status: "running" };
    await nextPoll();

    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success.mock.calls[0][0]).toBe("Server is online");
  });

  it("is not announced when the page opens on a server that already runs", async () => {
    reported = { status: "running" };
    renderHook(() => useServerStatus("s1", { status: "running" }));

    await settle();
    await nextPoll();

    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("other status changes", () => {
  it("a server that has stopped gets no notification of its own", async () => {
    reported = { status: "stopping" };
    renderHook(() => useServerStatus("s1", { status: "stopping" }));
    await settle();

    reported = { status: "stopped" };
    await nextPoll();

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a failed operation is still reported as an error, without a mob", async () => {
    reported = { status: "starting" };
    renderHook(() => useServerStatus("s1", { status: "starting" }));
    await settle();

    reported = { status: "error", containerStatus: "port is already allocated" };
    await nextPoll();

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Server operation failed", {
      description: "port is already allocated",
    });
  });
});
