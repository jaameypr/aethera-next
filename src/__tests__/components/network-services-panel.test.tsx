// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { ServiceView } from "@/lib/networks/service-types";

// The Services tab and the frame of a service's page: the list with its
// states, the buttons with the question before a stop or a restart, and a
// rotating service that ended and is told as gone.

const { replace, toast, path } = vi.hoisted(() => ({
  replace: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  path: { now: "/networks/hub/services/Lobby-1/console" },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }), usePathname: () => path.now }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

import { NetworkServicesPanel } from "@/components/networks/services/services-panel";
import { ServiceFrame, ServiceNoTabs, useNetworkService } from "@/components/networks/services/service-frame";
import { crumbTrail } from "@/components/layout/crumbs";
import { networkPermissionsOf } from "@/lib/networks/permissions";

const view = (over: Partial<ServiceView> = {}): ServiceView => ({
  name: "Lobby-1",
  task: "Lobby",
  kind: "server",
  static: false,
  listed: true,
  old: false,
  uniqueId: "u1",
  phase: "running",
  node: { id: "n1", name: "cn1", connected: true },
  players: 3,
  maxPlayers: 20,
  motd: null,
  startedAt: 1,
  cpuPercent: 12,
  memory: { usedBytes: 1024 ** 2 * 100, maxBytes: 1024 ** 2 * 512 },
  port: 1,
  minServices: 2,
  stopping: null,
  autoDelete: true,
  next: null,
  ...over,
});
const SURVIVAL = view({ name: "Survival-1", task: "Survival", static: true, uniqueId: "s1", minServices: 0, autoDelete: false });
const PROXY = view({ name: "Proxy-1", task: "Proxy", kind: "proxy", uniqueId: "p1" });
const FACTS = { readAt: 1, stale: false, problem: null, bridge: true };

let routes: Record<string, () => { status: number; body: unknown }>;
let calls: { key: string; body: unknown }[];

beforeEach(() => {
  routes = {};
  calls = [];
  vi.clearAllMocks();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const { status, body } = routes[key]?.() ?? { status: 404, body: { code: "NETWORK_NOT_FOUND" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const LIST = "GET /api/networks/hub/services";
const ONE = "GET /api/networks/hub/services/Lobby-1";
const list = (services: ServiceView[], more = {}) => () => ({ status: 200, body: { ...FACTS, ...more, services } });
const one = (service: ServiceView | null, more = {}) => () => ({ status: 200, body: { ...FACTS, ...more, service } });
const posts = () => calls.filter((c) => c.key.startsWith("POST"));
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("the Services tab", () => {
  it("lists every service with its game mode, node, state and players, each a link to its page", async () => {
    routes[LIST] = list([view(), PROXY, { ...SURVIVAL, phase: "stopped", players: null }]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    const link = await screen.findByRole("link", { name: "Lobby-1" });
    expect(link.getAttribute("href")).toBe("/networks/hub/services/Lobby-1");
    const rows = screen.getAllByTestId("service-row").map((row) => row.textContent);
    expect(rows[0]).toContain("Running");
    expect(rows[0]).toContain("Lobby · rotating");
    expect(rows[0]).toContain("cn1");
    expect(rows[0]).toContain("3 / 20");
    expect(rows[2]).toContain("Stopped");
    expect(rows[2]).toContain("Survival · static");
  });

  it("gives a viewer no button, and who may change services all three", async () => {
    routes[LIST] = list([view()]);
    render(<NetworkServicesPanel networkKey="hub" canChange={false} />);
    await screen.findByText("Lobby-1");
    expect(screen.queryAllByRole("button")).toEqual([]);
    // Nor are they sent to a console they may not open.
    expect(screen.queryByText(/for its console/)).toBeNull();
    cleanup();
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Lobby-1");
    expect(screen.getByText(/for its console/)).toBeTruthy();
    expect([button("Start Lobby-1"), button("Stop Lobby-1")].map((b) => b.disabled)).toEqual([true, false]);
  });

  it("offers a restart only of a service that CloudNet keeps when it stops", async () => {
    const CREATIVE = { ...SURVIVAL, name: "Creative-1", autoDelete: true };
    routes[LIST] = list([view(), CREATIVE, { ...SURVIVAL, name: "Odd-1", autoDelete: null }, SURVIVAL]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Lobby-1");
    expect(screen.getAllByRole("button", { name: /^Restart/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Restart Survival-1"]);
  });

  it("offers nothing while the state is old or the node is away, and says the state is old", async () => {
    routes[LIST] = list([view()], { stale: true, problem: "HOST_UNREACHABLE" });
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("No node of this network is connected to the panel right now.");
    expect(button("Stop Lobby-1").disabled).toBe(true);
    cleanup();
    routes[LIST] = list([view({ old: true, node: { id: "n1", name: "cn1", connected: false } })]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Lobby-1");
    expect(button("Stop Lobby-1").disabled).toBe(true);
    cleanup();
    // Its runner is there, CloudNet beside it is not.
    routes[LIST] = list([view({ old: true })]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Lobby-1");
    expect(button("Stop Lobby-1").disabled).toBe(true);
  });

  it("says that there are none only when CloudNet was read", async () => {
    routes[LIST] = list([]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("No services");
    cleanup();
    routes[LIST] = list([], { readAt: null, stale: true });
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText(/nobody can say|cannot be read|does not answer/i);
    expect(screen.queryByText("No services")).toBeNull();
  });

  it("shows a name that is no address as text, without a link or a button", async () => {
    routes[LIST] = list([view({ name: "<img src=x onerror=alert(1)>" })]);
    const { container } = render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("<img src=x onerror=alert(1)>");
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("leaves the page when the network is not there any more", async () => {
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/networks"));
  });
});

describe("the buttons of a service", () => {
  const CHANGE = "POST /api/networks/hub/services/Lobby-1/lifecycle";

  it("ask before a rotating one is stopped, and say that CloudNet may start another", async () => {
    routes[LIST] = list([view()]);
    routes[CHANGE] = () => ({ status: 200, body: { outcome: "stopping", name: "Lobby-1" } });
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Lobby-1");
    fireEvent.click(button("Stop Lobby-1"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Stop Lobby-1?")).toBeTruthy();
    expect(dialog.textContent).toContain("CloudNet keeps at least 2 of Lobby running, so it may start another one right away.");
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Lobby-1 is stopping"));
    expect(posts()).toEqual([{ key: CHANGE, body: { action: "stop", run: "u1" } }]);
    // The state is asked for again at once.
    expect(calls.at(-1)?.key).toBe(LIST);
  });

  it("show a service that was told to stop as stopping, and offer to end it by force, with the question what that costs", async () => {
    routes[LIST] = list([{ ...SURVIVAL, name: "Lobby-1", stopping: { restart: false, forced: false } }]);
    routes[CHANGE] = () => ({ status: 200, body: { outcome: "done", name: "Lobby-1" } });
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Stopping");
    expect(screen.queryByText("Running")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop Lobby-1" })).toBeNull();
    expect([button("Start Lobby-1"), button("Restart Lobby-1")].map((b) => b.disabled)).toEqual([true, true]);
    fireEvent.click(button("End Lobby-1 by force"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("may still be saving");
    expect(dialog.textContent).toContain("what it has not saved by then is lost");
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "End by force" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Lobby-1 was ended"));
    expect(posts()).toEqual([{ key: CHANGE, body: { action: "force", run: "s1" } }]);
  });

  it("offer nothing more while it is ended by force, and say so of a restart under way", async () => {
    routes[LIST] = list([view({ stopping: { restart: true, forced: true } })]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Restarting");
    expect(screen.getAllByRole("button").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });

  it("ask about force when the service takes no command to stop, and send it only then", async () => {
    routes[LIST] = list([view()]);
    routes[CHANGE] = () => ({ status: 409, body: { error: "raw text", code: "SERVICE_NO_STOP_COMMAND" } });
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Lobby-1");
    fireEvent.click(button("Stop Lobby-1"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop" }));
    await screen.findByText("End Lobby-1 by force?");
    expect(screen.getByRole("dialog").textContent).toContain("takes no command to stop right now");
    expect(toast.error).not.toHaveBeenCalled();
    expect(posts().map((p) => (p.body as { action: string }).action)).toEqual(["stop"]);
  });

  it("say of a static one that it keeps its files, and nothing is sent on Cancel", async () => {
    routes[LIST] = list([SURVIVAL]);
    render(<NetworkServicesPanel networkKey="hub" canChange />);
    await screen.findByText("Survival-1");
    fireEvent.click(button("Stop Survival-1"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("keeps its files");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(posts()).toEqual([]);
  });

  it("start a stopped one without a question, also one that CloudNet let go of or keeps as prepared", async () => {
    routes["POST /api/networks/hub/services/Survival-1/lifecycle"] = () => ({ status: 200, body: { outcome: "done", name: "Survival-1" } });
    for (const over of [{ phase: "stopped" }, { listed: false, phase: "stopped", uniqueId: null, next: "Survival-1" }, { phase: "starting", startedAt: null }] as Partial<ServiceView>[]) {
      calls = [];
      routes[LIST] = list([{ ...SURVIVAL, ...over }]);
      render(<NetworkServicesPanel networkKey="hub" canChange />);
      await screen.findByText("Survival-1");
      fireEvent.click(button("Start Survival-1"));
      await waitFor(() => expect(posts()).toEqual([{ key: "POST /api/networks/hub/services/Survival-1/lifecycle", body: { action: "start", ...(over.uniqueId === null ? {} : { run: "s1" }) } }]));
      expect(screen.queryByRole("dialog")).toBeNull();
      cleanup();
    }
  });

  it("say a refusal by its code, in words, and an outcome nobody knows as such", async () => {
    routes[LIST] = list([view({ autoDelete: false })]);
    const restart = async () => {
      render(<NetworkServicesPanel networkKey="hub" canChange />);
      await screen.findByText("Lobby-1");
      fireEvent.click(button("Restart Lobby-1"));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Restart" }));
    };
    routes[CHANGE] = () => ({ status: 409, body: { error: "raw text", code: "NODE_OFFLINE" } });
    await restart();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The node is not connected, so nothing was done."));
    cleanup();
    routes[CHANGE] = () => ({ status: 200, body: { outcome: "unknown", name: "Lobby-1" } });
    await restart();
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("did not answer in time")));
    cleanup();
    routes[CHANGE] = () => ({ status: 200, body: { outcome: "already", name: "Lobby-1" } });
    await restart();
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("Lobby-1 was started already, so nothing was sent."));
    cleanup();
    routes[CHANGE] = () => ({ status: 500, body: { error: "raw text", code: "ODD" } });
    await restart();
    await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("That did not work."));
  });
});

describe("the frame of a service's page", () => {
  const Tab = () => <p>tab of {useNetworkService().service.name}</p>;
  const frame = (role: "manager" | "viewer" = "manager") =>
    render(
      <ServiceFrame networkKey="hub" name="Lobby-1" permissions={[...networkPermissionsOf(role)]}>
        <Tab />
      </ServiceFrame>,
    );

  it("draws its tab once the service was found, with its facts", async () => {
    routes[ONE] = one(view({ motd: "<b>Hi</b>" }));
    const { container } = frame();
    expect(screen.queryByText("tab of Lobby-1")).toBeNull();
    await screen.findByText("tab of Lobby-1");
    expect(screen.getByText("<b>Hi</b>")).toBeTruthy();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByRole("heading", { name: "Lobby-1" })).toBeTruthy();
  });

  it("gives a viewer no button", async () => {
    routes[ONE] = one(view());
    frame("viewer");
    await screen.findByText("tab of Lobby-1");
    expect(screen.queryAllByRole("button")).toEqual([]);
    cleanup();
    render(<ServiceNoTabs />);
    expect(screen.getByText(/Your role in this network shows you its services/)).toBeTruthy();
  });

  it("says why there is no restart, and what happens after a stop instead", async () => {
    routes[ONE] = one(view());
    frame();
    await screen.findByText(/There is no restart: .* keeps at least 2 of Lobby running/);
    cleanup();
    routes[ONE] = one(view({ autoDelete: false }));
    frame();
    await screen.findByText("tab of Lobby-1");
    expect(screen.queryByText(/There is no restart/)).toBeNull();
    expect(button("Restart Lobby-1").disabled).toBe(false);
  });

  it("does not say that a static service is deleted: its files stay", async () => {
    routes[ONE] = one(view({ static: true, minServices: 0 }));
    frame();
    await screen.findByText(/There is no restart: CloudNet lets go of this service when it stops\. Its files stay on the node/);
    cleanup();
    // Nothing can be done now, so nothing is advised.
    routes[ONE] = one(view({ static: true, old: true }));
    frame();
    await screen.findByText(/nothing can be done with this service/);
    expect(screen.queryByText(/There is no restart/)).toBeNull();
  });

  it("says that a stop takes its time, instead", async () => {
    routes[ONE] = one(view({ stopping: { restart: false, forced: false } }));
    frame();
    await screen.findByText(/It saves and shuts down, which can take a minute/);
    expect(screen.queryByText(/There is no restart/)).toBeNull();
  });

  it("does not start one in whose place CloudNet would start another, and says so", async () => {
    routes[ONE] = one(view({ name: "Lobby-1", static: true, listed: false, uniqueId: null, phase: "stopped", autoDelete: null, next: "Lobby-0" }));
    frame();
    await screen.findByText(/Lobby-1 cannot be started now: .*Start Lobby-0 first/);
    expect(button("Start Lobby-1").disabled).toBe(true);
  });

  it("says that a service that is none here is gone, with a link to the list", async () => {
    routes[ONE] = one(null);
    frame();
    await screen.findByText("Lobby-1 is gone");
    expect(screen.getByRole("link", { name: "To the services" }).getAttribute("href")).toBe("/networks/hub/services");
    expect(screen.queryByText("tab of Lobby-1")).toBeNull();
  });

  it("does not say gone while CloudNet cannot be read", async () => {
    for (const more of [{ readAt: null, stale: true }, { stale: true }, { problem: "TIMEOUT" }]) {
      routes[ONE] = one(null, more);
      frame();
      await screen.findByText("The services cannot be read");
      expect(screen.queryByText("Lobby-1 is gone")).toBeNull();
      cleanup();
    }
  });

  it("tells when a rotating one ended while it was open, and shows its successor only when asked", async () => {
    vi.useFakeTimers();
    routes[ONE] = one(view());
    frame();
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    expect(screen.getByText("tab of Lobby-1")).toBeTruthy();
    routes[ONE] = one(view({ uniqueId: "u2" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(screen.queryByText("tab of Lobby-1")).toBeNull();
    expect(screen.getByText(/CloudNet has started a new one with the same name/)).toBeTruthy();
    fireEvent.click(button("Open the new Lobby-1"));
    expect(screen.getByText("tab of Lobby-1")).toBeTruthy();
    routes[ONE] = one(null);
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(screen.getByText("Lobby-1 is gone")).toBeTruthy();
  });

  it("goes on with a static one that CloudNet made anew", async () => {
    vi.useFakeTimers();
    routes[ONE] = one(view({ static: true }));
    frame();
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
    routes[ONE] = one(view({ static: true, uniqueId: "u2" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(4000)));
    expect(screen.getByText("tab of Lobby-1")).toBeTruthy();
  });

  it("stops asking when the login or the right is gone, and says so", async () => {
    for (const [status, text] of [[401, /login has ended/], [403, /no longer have access/]] as const) {
      routes[ONE] = () => ({ status, body: {} });
      frame();
      await screen.findByText(text);
      cleanup();
    }
  });
});

describe("the breadcrumb of a service", () => {
  it("leads back to the list, and has the service's name as its page gives it", () => {
    const trail = (pathname: string, labels = {}) =>
      crumbTrail({ pathname, projects: [], labels: { hub: "Hub", ...labels }, t: (key) => key, adminHome: false });
    expect(trail("/networks/hub/services")).toEqual([
      { label: "nav.networks", href: "/networks" },
      { label: "Hub", href: "/networks/hub" },
      { label: "networks.tabs.services" },
    ]);
    expect(trail("/networks/hub/services/Lobby%231/console", { "Lobby%231": "Lobby#1" }).slice(2)).toEqual([
      { label: "networks.tabs.services", href: "/networks/hub/services" },
      { label: "Lobby#1" },
    ]);
  });
});
