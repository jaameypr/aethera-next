// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useNetworkNodeWait, waitOf } from "@/lib/hooks/use-network-node-wait";

// The wait for a node: where it is on its way, when it stops asking (online,
// revoked, gone, access lost), and that it stops when its component goes.

const NODE = "65f0000000000000000000a1";
let answer: () => { status: number; body: unknown };
let asked: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  asked = 0;
  answer = () => ({ status: 200, body: { nodes: [{ id: NODE, state: "pending", online: false }] } });
  globalThis.fetch = vi.fn(async () => {
    asked += 1;
    const { status, body } = answer();
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
}

const row = (state: string, online = false) => ({ status: 200, body: { nodes: [{ id: NODE, state, online }] } });

describe("waiting for a node", () => {
  it("maps a row to where the node is", () => {
    expect(waitOf(undefined)).toBe("gone");
    expect(waitOf({ id: NODE, state: "removed", online: false })).toBe("gone");
    expect(waitOf({ id: NODE, state: "pending", online: false })).toBe("pending");
    expect(waitOf({ id: NODE, state: "active", online: false })).toBe("enrolled");
    expect(waitOf({ id: NODE, state: "active", online: true })).toBe("online");
    expect(waitOf({ id: NODE, state: "revoked", online: false })).toBe("revoked");
  });

  it("asks nothing without a node, and every 2 s with one", async () => {
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => useNetworkNodeWait("lobby", id), {
      initialProps: { id: null as string | null },
    });
    await tick();
    expect(asked).toBe(0);
    rerender({ id: NODE });
    await tick();
    expect(asked).toBe(1);
    expect(result.current).toBe("pending");
  });

  it("stops at online", async () => {
    answer = () => row("active", true);
    const { result } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    expect(result.current).toBe("online");
    await tick();
    expect(asked).toBe(1);
  });

  it("stops at revoked", async () => {
    answer = () => row("revoked");
    const { result } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    expect(result.current).toBe("revoked");
    await tick();
    expect(asked).toBe(1);
  });

  it("stops at gone, when the row is no longer in the list", async () => {
    answer = () => ({ status: 200, body: { nodes: [] } });
    const { result } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    expect(result.current).toBe("gone");
    await tick();
    expect(asked).toBe(1);
  });

  it("stops at gone on a 404: the network is not there for this user any more", async () => {
    answer = () => ({ status: 404, body: { error: "Network not found" } });
    const { result } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    expect(result.current).toBe("gone");
    await tick();
    expect(asked).toBe(1);
  });

  it("stops at lost on a 401 or 403, instead of asking for ever", async () => {
    for (const status of [401, 403]) {
      asked = 0;
      answer = () => ({ status, body: {} });
      const { result, unmount } = renderHook(() => useNetworkNodeWait("lobby", NODE));
      await tick();
      expect(result.current, String(status)).toBe("lost");
      await tick();
      expect(asked, String(status)).toBe(1);
      unmount();
    }
  });

  it("asks again after a failed ask (500 or no answer)", async () => {
    answer = () => ({ status: 500, body: {} });
    const { result } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    expect(result.current).toBe("pending");
    answer = () => row("active", true);
    await tick();
    expect(result.current).toBe("online");
    expect(asked).toBe(2);
  });

  it("stops asking when its component goes", async () => {
    const { unmount } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    expect(asked).toBe(1);
    unmount();
    await tick();
    await tick();
    expect(asked).toBe(1);
  });

  it("drops an answer that comes after the component went", async () => {
    let release: (() => void) | undefined;
    globalThis.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ ok: true, status: 200, json: async () => ({ nodes: [{ id: NODE, state: "active", online: true }] }) } as Response);
        }),
    ) as unknown as typeof fetch;
    const { result, unmount } = renderHook(() => useNetworkNodeWait("lobby", NODE));
    await tick();
    unmount();
    await act(async () => release?.());
    expect(result.current).toBe("pending");
  });
});
