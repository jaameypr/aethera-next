// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { LocalNodeCard } from "@/components/networks/local-node-card";

// How players get to the network on the panel's own machine (#64): each state
// of its hostname, and the form of who may change it.

const lang = vi.hoisted(() => ({ locale: "en" as "en" | "de" }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const ts = { en: i18n.buildT(i18n.getTranslations("en")), de: i18n.buildT(i18n.getTranslations("de")) };
  return { useLocale: () => ({ locale: lang.locale, t: ts[lang.locale], setLocale: vi.fn(), isPending: false }) };
});
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

// The switch measures its thumb; jsdom has no observer.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const URL = "/api/networks/lobby/local-route";
const ROUTE = {
  reason: null as "no-domain" | "host-off" | null,
  domain: "mc.example.com" as string | null,
  name: "lobby" as string | null,
  hostname: "lobby.mc.example.com" as string | null,
  proxyProtocol: false,
  live: true as boolean | null,
  why: null as string | null,
};
const NONE = { name: null, hostname: null, live: null };
const SETUP = {
  proxyPort: 44950,
  servicePorts: [44955, 45954],
  memoryMaxMb: 4096,
  commands: ["tasks task Proxy set startPort 44950", "tasks task Proxy set hostAddress public"],
  walls: { state: "kept", lostAt: null } as { state: string; lostAt: number | null } | null,
};

let answer: { route: typeof ROUTE | null; setup: typeof SETUP | null; canChange: boolean };
let change: (method: string, body: unknown) => { status: number; body: unknown };
let calls: { method: string; body: unknown }[];

beforeEach(() => {
  lang.locale = "en";
  toasts.success.mockReset();
  calls = [];
  answer = { route: { ...ROUTE }, setup: SETUP, canChange: true };
  change = () => ({ status: 200, body: answer });
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    expect(String(url)).toBe(URL);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, body });
    const res = method === "GET" ? { status: 200, body: answer } : change(method, body);
    return { ok: res.status < 300, status: res.status, json: async () => res.body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const show = async (route: Partial<typeof ROUTE> = {}, more: Partial<typeof answer> = {}) => {
  answer = { ...answer, ...more, route: { ...ROUTE, ...route } };
  render(<LocalNodeCard networkKey="lobby" />);
  await screen.findByTestId("local-node-card");
};
const save = () => screen.getByRole("button", { name: "Save hostname" }) as HTMLButtonElement;
const field = () => screen.getByLabelText("Hostname") as HTMLInputElement;

describe("the hostname's state", () => {
  it("shows the hostname, that the router passes it on, and what the proxy needs", async () => {
    await show();
    expect(screen.getByText("lobby.mc.example.com")).toBeTruthy();
    expect(screen.getByText("Passed on")).toBeTruthy();
    expect(screen.getByText(/Proxy on port 44950, services on 44955 to 45954, at most 4/)).toBeTruthy();
    for (const command of SETUP.commands) expect(screen.getByText(command)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Copy command: / })).toHaveLength(2);
  });

  it.each([
    ["no-bridge", /Docker has no bridge network/],
    ["name-twice", /A server on this machine has the same name/],
    [null, /The router does not run/],
  ])("says why the router does not pass it on (%s)", async (why, text) => {
    await show({ live: false, why });
    expect(screen.getByText("Not passed on")).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
  });

  it("does not claim a state the router has not said", async () => {
    await show({ live: null });
    expect(screen.getByText("Not known yet")).toBeTruthy();
    expect(screen.queryByText("Passed on")).toBeNull();
  });

  it.each([
    ["no-domain", /has no players' domain yet/],
    ["host-off", /runs no servers of its own/],
  ] as const)("without a way (%s) says why, and has no field", async (reason, text) => {
    await show({ ...NONE, reason, domain: null });
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByLabelText("Hostname")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save hostname" })).toBeNull();
    // The proxy's commands are for the router only.
    expect(screen.queryByText(SETUP.commands[1])).toBeNull();
  });

  it("a name left over without a domain can be taken away", async () => {
    await show({ reason: "no-domain", domain: null, hostname: null, live: null });
    fireEvent.click(screen.getByRole("button", { name: "Take the hostname away" }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ method: "DELETE", body: undefined }));
  });

  it("who may not change it sees the hostname alone", async () => {
    await show({}, { canChange: false, setup: null });
    expect(screen.getByText("lobby.mc.example.com")).toBeTruthy();
    expect(screen.queryByLabelText("Hostname")).toBeNull();
    expect(screen.queryByText(/Proxy on port/)).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it.each([
    [{ state: "kept", lostAt: null }, /are in place\. They are checked every half minute/, false],
    [{ state: "kept", lostAt: 1_790_000_000 }, /are in place\. They are checked every half minute/, true],
    [{ state: "failed", lostAt: null }, /could not be loaded\. Plugins could reach the panel and its database now/, false],
    [{ state: "unknown", lostAt: null }, /Right now nobody says whether/, false],
    [null, /Right now nobody says whether/, false],
  ])("says whether the rules around CloudNet stand (%j)", async (walls, text, lost) => {
    await show({}, { setup: { ...SETUP, walls } });
    const said = screen.getByTestId("local-node-walls").textContent!;
    expect(said).toMatch(text);
    expect(/Last found missing or changed, and loaded again: .*2026/.test(said)).toBe(lost);
  });

  it("asks for a proxy task of its own where the network has nodes on other machines", async () => {
    await show();
    expect(screen.queryByText(/give the proxy on this machine a task of its own/)).toBeNull();
    cleanup();
    render(<LocalNodeCard networkKey="lobby" clustered />);
    expect(await screen.findByText(/give the proxy on this machine a task of its own/)).toBeTruthy();
  });

  it("is nothing for a network without such a node", async () => {
    answer = { route: null, setup: null, canChange: false };
    const { container } = render(<LocalNodeCard networkKey="lobby" />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => {});
    expect(container.innerHTML).toBe("");
  });

  it("is in German too", async () => {
    lang.locale = "de";
    await show({ live: false, why: "no-bridge" });
    expect(screen.getByText("So kommen Spieler hinein")).toBeTruthy();
    expect(screen.getByText("Wird nicht weitergegeben")).toBeTruthy();
    expect(screen.getByText(/Docker hat auf dieser Maschine kein Bridge-Netz/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hostnamen speichern" })).toBeTruthy();
    expect(screen.getByTestId("local-node-walls").textContent).toMatch(/^Die Regeln, die CloudNet vom Panel fernhalten, stehen/);
    cleanup();
    await show({ ...NONE, reason: "host-off", domain: null });
    expect(screen.getByText(/hat keine eigenen Server und damit keinen Router/)).toBeTruthy();
  });
});

describe("changing it", () => {
  it("sends the name and the PROXY switch, whose warning shows once it is on", async () => {
    await show(NONE);
    expect(screen.getByText(/This network has no hostname yet/)).toBeTruthy();
    expect(save().disabled).toBe(true);
    expect(screen.getByText(/login-ratelimit/)).toBeTruthy();
    fireEvent.change(field(), { target: { value: "play" } });
    const proxy = screen.getByRole("switch", { name: /PROXY protocol/ });
    fireEvent.click(proxy);
    expect(screen.getByText(/haproxy-protocol = true in velocity\.toml/)).toBeTruthy();
    expect(proxy.getAttribute("aria-describedby")).toBeTruthy();
    change = () => {
      answer = { ...answer, route: { ...ROUTE, name: "play", hostname: "play.mc.example.com", proxyProtocol: true } };
      return { status: 200, body: answer };
    };
    fireEvent.click(save());
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Players now join through play.mc.example.com."));
    expect(calls.at(-1)).toEqual({ method: "PUT", body: { name: "play", proxyProtocol: true } });
    expect(screen.getByText("play.mc.example.com")).toBeTruthy();
    // As stored: nothing to save.
    expect(save().disabled).toBe(true);
  });

  it.each([
    [409, { code: "ROUTE_NAME_TAKEN" }, /A server on the panel's machine has that name/],
    [409, { code: "ROUTE_NAME_HELD", until: "2026-12-16T10:00:00Z" }, /held for whoever had it until .*2026/],
    [400, { code: "ROUTE_NAME_INVALID" }, /1 to 63 letters, digits or dashes/],
    [404, { code: "NO_LOCAL_NODE" }, /no node on the panel's machine any more/],
    [403, { code: "NETWORK_FORBIDDEN" }, /./],
    [500, { error: "<b>boom</b> at /srv/secret" }, /The hostname could not be changed/],
  ])("a refusal (%i %j) is said in the user's words, and what was typed stays", async (status, body, text) => {
    await show();
    fireEvent.change(field(), { target: { value: "play" } });
    change = () => ({ status, body });
    fireEvent.click(save());
    expect((await screen.findByRole("alert")).textContent).toMatch(text);
    expect(screen.getByRole("alert").textContent).not.toContain("/srv/secret");
    expect(field().value).toBe("play");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("a refresh changes the state shown, not what is being typed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await show();
    fireEvent.change(field(), { target: { value: "half-ty" } });
    answer = { ...answer, route: { ...ROUTE, live: false } };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByText("Not passed on")).toBeTruthy();
    expect(field().value).toBe("half-ty");
  });
});
