// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useStoredFlag, useStoredText } from "@/lib/hooks/use-client-store";

// A flag kept in localStorage. A browser may keep none (storage blocked,
// or none at all, as in Node 26's jsdom): the page must still render, and
// the flag then lasts as long as the page.

const original = Object.getOwnPropertyDescriptor(window, "localStorage");

function storageIs(value: unknown) {
  Object.defineProperty(window, "localStorage", { configurable: true, get: () => value });
}

function storageThrows() {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get: () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  });
}

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(window, "localStorage", original);
});

describe("useStoredFlag", () => {
  it("reads and writes the flag through localStorage", () => {
    const stored = memoryStorage();
    storageIs(stored);
    stored.setItem("flag-a", "1");
    const { result } = renderHook(() => useStoredFlag("flag-a"));
    expect(result.current[0]).toBe(true);

    act(() => result.current[1](false));
    expect(result.current[0]).toBe(false);
    expect(stored.getItem("flag-a")).toBe("0");
  });

  it("renders unset and keeps a change for the page where there is no localStorage", () => {
    storageIs(undefined);
    const { result } = renderHook(() => useStoredFlag("flag-b"));
    expect(result.current[0]).toBe(false);

    act(() => result.current[1](true));
    expect(result.current[0]).toBe(true);
  });

  it("renders unset and keeps a change for the page where reading localStorage is refused", () => {
    storageThrows();
    const { result } = renderHook(() => useStoredFlag("flag-c"));
    expect(result.current[0]).toBe(false);

    act(() => result.current[1](true));
    expect(result.current[0]).toBe(true);
  });
});

describe("useStoredText", () => {
  it("reads and writes the text through localStorage, null before it was set", () => {
    const stored = memoryStorage();
    storageIs(stored);
    const { result } = renderHook(() => useStoredText("text-a"));
    expect(result.current[0]).toBeNull();

    act(() => result.current[1]("list"));
    expect(result.current[0]).toBe("list");
    expect(stored.getItem("text-a")).toBe("list");
  });

  it("keeps a change for the page where localStorage throws", () => {
    storageThrows();
    const { result } = renderHook(() => useStoredText("text-b"));
    expect(result.current[0]).toBeNull();
    act(() => result.current[1]("list"));
    expect(result.current[0]).toBe("list");
  });
});
