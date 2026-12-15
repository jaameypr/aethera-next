// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { ServiceView } from "@/lib/networks/service-types";

// The Console and Logs tabs of a network's service: the views of the Docker
// servers with the service's own lines as plain text, one command at a time
// to this run of the service, and what the page says when it ends.

const { toast, locale, stream } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  locale: { now: "en" as "en" | "de" },
  stream: {
    url: null as string | null,
    onEvent: (() => {}) as (event: string, data: unknown) => void,
    onRefused: (() => {}) as (refusal: { status: number; code?: string }) => void,
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => "/networks/hub/services/Survival-1/console" }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/hooks/use-event-stream", () => ({
  useEventStream: (url: string | null, o: Pick<typeof stream, "onEvent" | "onRefused">) => {
    Object.assign(stream, { url, ...o });
    return { connected: url !== null, restart: () => {} };
  },
}));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const ts = { en: i18n.buildT(i18n.getTranslations("en")), de: i18n.buildT(i18n.getTranslations("de")) };
  return { useLocale: () => ({ locale: locale.now, t: ts[locale.now], setLocale: vi.fn(), isPending: false }) };
});

import { COMMAND_MAX, ServiceConsole } from "@/components/networks/services/service-console";
import { ServiceFrame } from "@/components/networks/services/service-frame";
import { ServiceLogs } from "@/components/networks/services/service-logs";
import { CONSOLE_COMMAND_MAX } from "@/host/protocol/cloudnet";
import { networkPermissionsOf } from "@/lib/networks/permissions";

const SURVIVAL: ServiceView = {
  name: "Survival-1", task: "Survival", kind: "server", static: true, listed: true, old: false, uniqueId: "s1", phase: "running",
  node: { id: "n1", name: "cn1", connected: true }, players: 0, maxPlayers: 20, motd: null, startedAt: 1, cpuPercent: null,
  memory: null, port: 1, minServices: 0, stopping: null, autoDelete: false, next: null,
};
const API = "/api/networks/hub/services/Survival-1";
const HISTORY = "aethera:cloudnet-history:u1:hub/Survival-1";

let service: ServiceView | null;
let facts: Record<string, unknown>;
let answers: Record<string, { status: number; body: unknown } | (() => never)>;
let posts: unknown[];

beforeEach(() => {
  locale.now = "en";
  service = SURVIVAL;
  facts = { readAt: 1, stale: false, problem: null, bridge: true };
  answers = {};
  posts = [];
  vi.clearAllMocks();
  window.sessionStorage.clear();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") posts.push([url, JSON.parse(String(init.body))]);
    const answer = url === API ? { status: 200, body: { ...facts, service } } : answers[url];
    if (typeof answer === "function") return answer();
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body } as Response;
  }) as typeof fetch;
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

async function show(tab: ReactNode = <ServiceConsole userId="u1" />) {
  const shown = render(
    <ServiceFrame networkKey="hub" name="Survival-1" permissions={[...networkPermissionsOf("manager")]}>
      {tab}
    </ServiceFrame>,
  );
  await screen.findByRole("log");
  return shown;
}
const input = () => screen.getByRole("textbox") as HTMLInputElement;
const rows = () => [...screen.getByRole("log").children].map((row) => row.textContent);
const event = (name: string, data: unknown) => act(() => stream.onEvent(name, data));
const run = async (command: string) => {
  fireEvent.change(input(), { target: { value: command } });
  await act(async () => void fireEvent.submit(input().form!));
};
const took = (outcome = "sent") => (answers[`${API}/command`] = { status: 200, body: { outcome } });
const refuse = (status: number, code: string, reason?: string) =>
  (answers[`${API}/command`] = { status, body: { error: "raw text", code, reason } });

describe("the output of a service", () => {
  it("is that of this run of it, as text, with what is new after a new connection", async () => {
    const { container } = await show();
    expect(stream.url).toBe(`${API}/stream?run=s1`);
    event("snapshot", { lines: ["<img src=x onerror=alert(1)>", "b"] });
    event("lines", { lines: ["[main/ERROR]: c"], gap: false });
    event("snapshot", { lines: ["b", "[main/ERROR]: c", "d"] });
    event("lines", { lines: ["e"], gap: true });
    expect(rows()).toEqual(["<img src=x onerror=alert(1)>", "b", "[main/ERROR]: c", "d", "Some lines were missed here.", "e"]);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("[main/ERROR]: c").className).toContain("text-destructive");
  });

  it("takes nothing that is not a line", async () => {
    await show();
    expect(rows()).toEqual(["Loading logs…"]);
    for (const odd of [undefined, null, "x", {}, { lines: "x" }, { lines: [5, null] }]) event("snapshot", odd);
    expect(rows()).toEqual(["No logs available"]);
  });

  it("says why it cannot be read, by its code, until it can", async () => {
    await show();
    event("state", { reachable: false, code: "CLOUDNET_UNREACHABLE" });
    expect(screen.getByText(/CloudNet does not answer on the node/)).toBeTruthy();
    expect(input().disabled).toBe(false);
    event("state", { reachable: false, code: "HOST_UNREACHABLE" });
    expect(input().disabled).toBe(true);
    event("state", { reachable: true });
    expect(screen.queryByText(/does not answer/)).toBeNull();
    expect(input().disabled).toBe(false);
  });

  it("stops when the service is gone, and goes on with a static one that was made anew", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await show();
    event("snapshot", { lines: ["old"] });
    event("end", { reason: "gone" });
    expect(stream.url).toBeNull();
    expect(screen.getByText("This service has ended, and its output with it.")).toBeTruthy();
    expect(input().disabled).toBe(true);
    service = { ...SURVIVAL, uniqueId: "s2" };
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(stream.url).toBe(`${API}/stream?run=s2`);
    event("snapshot", { lines: ["new"] });
    expect(rows()).toEqual(["old", "new"]);
  });

  it("stops with the right and the login, and connects again only where that helps", async () => {
    await show();
    event("end", { reason: "access" });
    expect(stream.url).toBeNull();
    expect(screen.getByText(/no longer have access/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect again" })).toBeNull();
    for (const [end, text] of [
      [() => stream.onEvent("end", { reason: "replaced" }), /open in too many tabs/],
      [() => stream.onRefused({ status: 401 }), /Your login has ended/],
      [() => stream.onRefused({ status: 418 }), /refuses to show this console \(418\)/],
    ] as const) {
      cleanup();
      await show();
      act(end);
      expect(stream.url).toBeNull();
      expect(screen.getByText(text)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Connect again" }));
      expect(stream.url).toBe(`${API}/stream?run=s1`);
    }
    // The panel ends these by itself, and is asked again.
    for (const reason of ["login", "unchecked"]) event("end", { reason });
    expect(stream.url).not.toBeNull();
  });
});

describe("a command for a service", () => {
  it("goes to this run of it, and is shown in the output that answers it", async () => {
    took();
    await show();
    event("snapshot", { lines: ["up"] });
    await run("  say <b>hi</b> ");
    expect(posts).toEqual([[`${API}/command`, { command: "say <b>hi</b>", run: "s1" }]]);
    event("lines", { lines: ["[Server] hi"], gap: false });
    expect(rows()).toEqual(["up", "> say <b>hi</b>", "[Server] hi"]);
    expect(input().value).toBe("");
    expect(JSON.parse(window.sessionStorage.getItem(HISTORY)!)).toEqual(["say <b>hi</b>"]);
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(input().value).toBe("say <b>hi</b>");
  });

  it("that is refused goes back into the input, is told by its code, and is not kept", async () => {
    await show();
    for (const [refusal, text] of [
      [["COMMAND_REFUSED", "cloudnet"], /would be a command for CloudNet itself/],
      [["COMMAND_LIMIT"], /Too many commands/],
      [["SERVICE_NOT_RUNNING"], /does not run right now/],
      [["ODD"], /^That did not work\.$/],
    ] as const) {
      refuse(409, refusal[0], refusal[1]);
      await run("login secret");
      expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(text));
      expect(input().value).toBe("login secret");
      expect(rows()).toHaveLength(1);
      expect(screen.queryByText(/> login secret/)).toBeNull();
    }
    expect(window.sessionStorage.getItem(HISTORY)).toBeNull();
  });

  it("of which nobody knows whether it arrived is told as such", async () => {
    took("unknown");
    await show();
    await run("stop");
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("nobody knows whether Survival-1 got the command"));
    expect(rows()).toEqual(["> stop"]);
  });

  it("is one line: of a paste only the first is taken, and nothing is sent", async () => {
    await show();
    const paste = createEvent.paste(input(), { clipboardData: { getData: () => "say hi\r\nop Steve\n" } });
    fireEvent(input(), paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(input().value).toBe("say hi");
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("first of the 2 pasted lines"));
    expect(posts).toEqual([]);
    expect(COMMAND_MAX).toBe(CONSOLE_COMMAND_MAX);
    expect(input().maxLength).toBe(COMMAND_MAX);
  });

  it("is not offered while the service does not run, or what is shown is old", async () => {
    for (const [over, more, placeholder] of [
      [{ phase: "stopped", startedAt: null }, {}, "It must run to take a command"],
      [{ phase: "starting", startedAt: null }, {}, "It must run to take a command"],
      [{ listed: false, uniqueId: null, phase: "stopped", startedAt: null }, {}, "It must run to take a command"],
      [{}, { stale: true }, "Not available right now"],
      [{ old: true, node: { id: "n1", name: "cn1", connected: false } }, {}, "Not available right now"],
      // Its runner is there, CloudNet beside it is not.
      [{ old: true }, {}, "Not available right now"],
    ] as const) {
      service = { ...SURVIVAL, ...over } as ServiceView;
      facts = { ...facts, stale: false, ...more };
      await show();
      expect(input().disabled, placeholder).toBe(true);
      expect(input().placeholder).toBe(placeholder);
      if (service.uniqueId === null) expect(stream.url).toBeNull();
      cleanup();
    }
  });

  it("has its names for a screen reader, in German as well", async () => {
    locale.now = "de";
    await show();
    expect(screen.getByRole("log", { name: "Ausgabe von Survival-1" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Befehl für Survival-1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Befehl senden" })).toBeTruthy();
    event("end", { reason: "gone" });
    expect(screen.getByText("Dieser Service ist beendet und seine Ausgabe damit auch.")).toBeTruthy();
  });
});

describe("the log of a service", () => {
  const lines = (...said: unknown[]) => (answers[`${API}/log`] = { status: 200, body: { lines: said } });

  it("is the last lines as text, read again when asked", async () => {
    lines("<b>one</b>", 5, "two");
    const { container } = await show(<ServiceLogs />);
    await screen.findByText("<b>one</b>");
    expect(container.querySelector("b")).toBeNull();
    expect(rows()).toEqual(["<b>one</b>", "two"]);
    expect(screen.getByText(/keeps only the last lines/)).toBeTruthy();
    lines("two", "three");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("three");
    expect(rows()).toEqual(["two", "three"]);
    // CloudNet does not say what went to which stream.
    expect(screen.queryByRole("button", { name: "stderr" })).toBeNull();
  });

  it("says when there are none, and why they could not be read, and keeps what was", async () => {
    lines();
    await show(<ServiceLogs />);
    await screen.findByText("CloudNet has no lines of this service.");
    cleanup();
    lines("one");
    await show(<ServiceLogs />);
    await screen.findByText("one");
    answers[`${API}/log`] = { status: 503, body: { error: "raw text", code: "HOST_UNREACHABLE" } };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("The node, or CloudNet on it, does not answer right now. Try again in a moment.");
    expect(rows()).toEqual(["one"]);
    answers[`${API}/log`] = () => {
      throw new TypeError("no connection");
    };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByText("The lines could not be read.")).toBeTruthy());
  });

  it("asks nothing for a service CloudNet does not list", async () => {
    service = { ...SURVIVAL, listed: false, uniqueId: null, phase: "stopped" };
    await show(<ServiceLogs />);
    expect(screen.getByText("CloudNet has no lines of this service.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
