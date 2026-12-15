// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";

// The console and the log of a Docker server, whose views the services of a
// CloudNet network use as well: what they do for a Docker server stays.

const { toast, logs } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  logs: { asked: [] as unknown[], now: {} as Record<string, unknown> },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/hooks/use-server-logs", () => ({
  useServerLogs: (...args: unknown[]) => {
    logs.asked.push(args);
    return logs.now;
  },
}));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import { ServerLogsTab } from "@/components/servers/ServerLogsTab";
import { ConsoleTab } from "@/components/servers/tabs/ConsoleTab";
import { stubStorage } from "./fake-storage";

const line = (id: number, message: string, stream = "stdout") => ({ id, message, stream, timestamp: "2026-12-15T10:00:00Z" });
const HISTORY = "aethera:console-history:s1";
let kept: Map<string, string>;
let sent: [string, unknown][];
let answer: () => Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  kept = stubStorage();
  sent = [];
  answer = async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response;
  logs.asked = [];
  logs.now = { logs: [line(0, "[10:00:00] hello"), line(1, "bad", "stderr")], connected: true, loading: false, reload: vi.fn(), clear: vi.fn() };
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push([String(url), JSON.parse(String(init?.body))]);
    return answer();
  }) as typeof fetch;
});
afterEach(cleanup);

const tab = (status = "running", hostReachable?: boolean) =>
  render(<ConsoleTab serverId="s1" projectKey="p" serverStatus={status} hostReachable={hostReachable} />);
const input = () => screen.getByRole("textbox") as HTMLInputElement;
const run = async (command: string) => {
  fireEvent.change(input(), { target: { value: command } });
  await act(async () => void fireEvent.submit(input().form!));
};

describe("the console of a Docker server", () => {
  it("has its lines, whether it is live, and a button that reads them again", () => {
    const { container } = tab();
    expect(screen.getByText("hello").textContent).toBe("[10:00:00]hello");
    expect(screen.getByText("bad").className).toContain("text-destructive");
    expect(container.querySelector(".animate-pulse-ring")).not.toBeNull();
    expect(logs.asked[0]).toEqual(["s1", { live: true, maxLines: 500 }]);
    fireEvent.click(screen.getByRole("button", { name: "Load logs" }));
    expect(logs.now.reload).toHaveBeenCalledTimes(1);
  });

  it("sends a command and keeps it for the arrow keys, also one that fails, which is not given back", async () => {
    kept.set(HISTORY, JSON.stringify(["list"]));
    tab();
    await run(" say hi ");
    expect(sent).toEqual([["/api/servers/s1/console", { command: "say hi" }]]);
    answer = async () => ({ ok: false, status: 409, json: async () => ({ error: "The server is not running" }) }) as Response;
    await run("stop");
    expect(toast.error).toHaveBeenLastCalledWith("The server is not running");
    expect(input().value).toBe("");
    answer = async () => {
      throw new TypeError("no connection");
    };
    await run("stop");
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(JSON.parse(kept.get(HISTORY)!)).toEqual(["list", "say hi", "stop"]);
    const typed = ["ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowDown"].map((key) => {
      fireEvent.keyDown(input(), { key });
      return input().value;
    });
    expect(typed).toEqual(["stop", "say hi", "list", "list", "say hi", "stop", ""]);
  });

  it("leaves a paste to the browser", () => {
    tab();
    const paste = createEvent.paste(input(), { clipboardData: { getData: () => "a\nb" } });
    fireEvent(input(), paste);
    expect(paste.defaultPrevented).toBe(false);
  });

  it("takes no command while the server does not run or its node is away", () => {
    for (const [status, reachable] of [["stopped", undefined], ["running", false]] as const) {
      tab(status, reachable);
      expect(input().disabled).toBe(true);
      expect(input().placeholder).not.toBe("");
      cleanup();
    }
  });
});

describe("the log of a Docker server", () => {
  it("has its lines with their times, one stream alone, and is cleared", () => {
    render(<ServerLogsTab serverId="s1" serverStatus="stopped" />);
    const time = new Date("2026-12-15T10:00:00Z").toLocaleTimeString();
    expect(screen.getByText("bad").textContent).toBe(`${time}bad`);
    expect(logs.asked[0]).toEqual(["s1", { live: false, maxLines: 1000 }]);
    fireEvent.click(screen.getByRole("button", { name: "stderr" }));
    expect(screen.queryByText(/hello/)).toBeNull();
    expect(screen.getByText("bad")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(logs.now.clear).toHaveBeenCalledTimes(1);
  });
});
