// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode, type ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { useKeptPack } from "@/lib/utils/kept-pack";

// A modpack the panel keeps for the create wizard takes one of the user's
// upload places: the wizard lets go of it when it no longer has a use for
// it, and leaves it to the server that took it.

const ONE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const TWO = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
let deleted: string[];

beforeEach(() => {
  deleted = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") deleted.push(String(input));
      return Response.json({ ok: true });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const url = (id: string) => `/api/servers/mrpack/${id}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the create wizard's kept pack", () => {
  it("is let go of when another takes its place, and when it is cleared", async () => {
    const hook = renderHook(({ id }) => useKeptPack(id), { initialProps: { id: undefined as string | undefined } });
    hook.rerender({ id: ONE });
    await settle();
    expect(deleted).toEqual([]);

    hook.rerender({ id: TWO });
    await waitFor(() => expect(deleted).toEqual([url(ONE)]));

    hook.rerender({ id: undefined });
    await waitFor(() => expect(deleted).toEqual([url(ONE), url(TWO)]));
  });

  it("is let go of when the wizard goes, unless a server took it", async () => {
    const left = renderHook(() => useKeptPack(ONE));
    left.unmount();
    await waitFor(() => expect(deleted).toEqual([url(ONE)]));

    const taken = renderHook(() => useKeptPack(TWO));
    taken.result.current();
    taken.unmount();
    await settle();
    expect(deleted).toEqual([url(ONE)]);
  });

  it("taken by a server, is not let go of when the wizard starts over with another", async () => {
    const hook = renderHook(({ id }) => useKeptPack(id), { initialProps: { id: ONE as string | undefined } });
    hook.result.current();
    hook.rerender({ id: TWO });
    hook.rerender({ id: undefined });
    await waitFor(() => expect(deleted).toEqual([url(TWO)]));
  });

  it("is kept through the second mount of React's strict mode", async () => {
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;
    const hook = renderHook(() => useKeptPack(ONE), { wrapper });
    await settle();
    expect(deleted).toEqual([]);
    hook.unmount();
    await waitFor(() => expect(deleted).toEqual([url(ONE)]));
  });
});
