// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { clearConsoleHistory, readConsoleHistory, writeConsoleHistory } from "@/lib/utils/console-history";

// What was typed into a node's console stays in this tab, and goes with the
// login: the next user of the browser finds none of it.

const logout = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/app/(app)/actions/auth", () => ({ logoutAction: logout }));
vi.mock("@/components/layout/user-profile-dialog", () => ({ UserProfileDialog: () => null }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  return { useLocale: () => ({ locale: "en", t: i18n.buildT(i18n.getTranslations("en")) }) };
});

let stored: Map<string, string>;
const before = Object.getOwnPropertyDescriptor(window, "sessionStorage");

beforeEach(() => {
  stored = new Map();
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
      key: (i: number) => [...stored.keys()][i] ?? null,
      get length() {
        return stored.size;
      },
    },
  });
  stored.set("something:else", "stays");
  writeConsoleHistory("u1", "lobby", ["service Proxy-1 command secret"]);
  writeConsoleHistory("u1", "other", ["tasks list"]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (before) Object.defineProperty(window, "sessionStorage", before);
});

describe("the command history of a tab", () => {
  it("is read by its user and network only", () => {
    expect(readConsoleHistory("u1", "lobby")).toEqual(["service Proxy-1 command secret"]);
    expect(readConsoleHistory("u2", "lobby")).toEqual([]);
    expect(readConsoleHistory("u1", "lobb")).toEqual([]);
  });

  it("goes away as a whole, or all but one user's", () => {
    writeConsoleHistory("u12", "lobby", ["x"]);
    clearConsoleHistory("u1");
    expect([...stored.keys()].sort()).toEqual([
      "aethera:cloudnet-history:u1:lobby",
      "aethera:cloudnet-history:u1:other",
      "something:else",
    ]);
    clearConsoleHistory();
    expect([...stored.keys()]).toEqual(["something:else"]);
  });

  it("goes away when the user signs out", async () => {
    const { UserProfileButton } = await import("@/components/layout/user-profile-button");
    render(<UserProfileButton user={{ _id: "u1", username: "ada" } as never} collapsed={false} />);
    fireEvent.keyDown(screen.getByRole("button"), { key: "Enter" });
    const item = await screen.findByText("Logout");
    await act(async () => void fireEvent.click(item));
    expect(logout).toHaveBeenCalledTimes(1);
    expect([...stored.keys()]).toEqual(["something:else"]);
  });

  it("goes away when the panel ends the session", async () => {
    // jsdom does not navigate; it says so on the console.
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
    const { TokenRefresher } = await import("@/components/auth/token-refresher");
    render(<TokenRefresher />);
    await act(async () => void (await window.fetch("/api/networks/lobby/console")));
    expect([...stored.keys()]).toEqual(["something:else"]);
    log.mockRestore();
  });
});
