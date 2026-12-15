// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NetworkDiagram } from "@/components/networks/diagram/network-diagram";
import type { NetworkState } from "@/lib/networks/state-types";
import type { NetworkTabId } from "@/lib/networks/tabs";
import { NODE_1, NODE_2, fullNetwork, largeNetwork, letGo, network, node, oneSilent, service, task } from "../networks/diagram-fixture";
import { stubStorage } from "./fake-storage";

// The start page of a network: its live state as diagrams and as a list. It
// only shows. The real diagram library draws here, in both views.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const value = { locale: "en", t: i18n.buildT(i18n.getTranslations("en")), setLocale: vi.fn(), isPending: false };
  return { useLocale: () => value };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/context/theme-context", () => ({ useTheme: () => ({ theme: "light", setTheme: vi.fn() }) }));

class FakeSource {
  static all: FakeSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  readyState = 0;
  listeners: [string, (event: unknown) => void][] = [];
  closed = false;
  constructor(public url: string) {
    FakeSource.all.push(this);
  }
  addEventListener(name: string, listener: (event: unknown) => void) {
    this.listeners.push([name, listener]);
  }
  end(reason: string) {
    for (const [name, listener] of this.listeners) if (name === "end") listener({ data: JSON.stringify({ reason }) });
  }
  close() {
    this.closed = true;
  }
}

let narrow: boolean;
let calls: { url: string; method: string }[];
let log: { status: number; body: unknown };

beforeEach(() => {
  narrow = false;
  calls = [];
  log = { status: 200, body: { lines: ["[12:04:11 INFO]: Done (6.2s)!"] } };
  FakeSource.all = [];
  vi.stubGlobal("EventSource", FakeSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({
    // A wide window, unless the test says it is a phone.
    matches: query.includes("min-width") ? !narrow : query.includes("max-width") ? narrow : false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    const { status, body } = String(input).endsWith("/log") ? log : { status: 404, body: {} };
    return { ok: status < 300, status, json: async () => body } as Response;
  }));
  stubStorage();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL_TABS: NetworkTabId[] = ["overview", "services", "console", "players", "nodes"];

/** The page with this state on its stream. */
async function open(state: NetworkState | null = network(), over: Partial<Parameters<typeof NetworkDiagram>[0]> = {}) {
  const page = render(<NetworkDiagram networkKey="hub" userId="u1" tabs={ALL_TABS} canReadLog {...over} />);
  if (state) await say(state);
  return page;
}
async function say(state: NetworkState) {
  const source = FakeSource.all.at(-1)!;
  await act(async () => {
    source.onopen?.();
    source.onmessage?.({ data: JSON.stringify(state) });
  });
}
const tab = (name: string) => screen.getByRole("tab", { name });
/** A box of the diagram, by the start of what it says. */
const box = (name: RegExp) => screen.findByRole("button", { name });
const choose = async (name: string) => {
  await act(async () => {
    fireEvent.mouseDown(tab(name), { button: 0 });
  });
};

describe("a network's diagram", () => {
  it("reads the network's own state stream, and shows that it waits for it", async () => {
    await open(null);
    expect(FakeSource.all.map((s) => s.url)).toEqual(["/api/networks/hub/state/stream"]);
    expect(screen.getByRole("status").textContent).toContain("Loading the network");
  });

  it("shows the game modes first, and follows the state", async () => {
    await open();
    expect(tab("Game modes").getAttribute("aria-selected")).toBe("true");
    await box(/^Lobby-1, Lobby, Running, 12 players, vm-1/);
    const state = network();
    await say({ ...state, services: [...state.services.filter((s) => s.name !== "Lobby-1"), service("Lobby-2", { phase: "starting", players: null })] });
    await box(/^Lobby-2, Lobby, Starting…/);
    expect(screen.queryByRole("button", { name: /^Lobby-1,/ })).toBeNull();
  });

  it("shows the nodes in the other view", async () => {
    await open();
    await choose("Nodes");
    await box(/^vm-1, Connected · 3 services, Memory 6 GB of 16 GB/);
    expect(screen.queryByRole("button", { name: /^Lobby, rotating/ })).toBeNull();
  });

  it("can be looked at only: no box can be moved, joined, marked or deleted, and there is no menu", async () => {
    const { container } = await open();
    const lobby = await box(/^Lobby-1,/);
    for (const sign of [".draggable.react-flow__node", ".react-flow__node.selectable", ".connectable", ".connectablestart", ".connectableend", ".connectionindicator", "[draggable=true]"]) {
      expect(container.querySelector(sign), sign).toBeNull();
    }
    const before = container.querySelectorAll(".react-flow__node").length;
    fireEvent.contextMenu(lobby);
    expect(screen.queryByRole("menu")).toBeNull();
    lobby.focus();
    for (const key of ["Delete", "Backspace", "ArrowRight"]) fireEvent.keyDown(lobby, { key });
    expect(container.querySelectorAll(".react-flow__node").length).toBe(before);
  });

  it("keeps the chosen view for this user, not for another one", async () => {
    const first = await open();
    await choose("List");
    expect(tab("List").getAttribute("aria-selected")).toBe("true");
    first.unmount();
    (await open()).unmount();
    await open();
    expect(tab("List").getAttribute("aria-selected")).toBe("true");
    cleanup();
    await open(network(), { userId: "u2" });
    expect(tab("Game modes").getAttribute("aria-selected")).toBe("true");
  });

  it("shows the list first on a phone", async () => {
    narrow = true;
    await open();
    expect(tab("List").getAttribute("aria-selected")).toBe("true");
  });

  it("draws a large network, folded", async () => {
    const { container } = await open(largeNetwork());
    await box(/^\+ 66 more, 66 players, shows all of them/);
    expect(container.querySelectorAll(".react-flow__node").length).toBeLessThan(170);
  });
});

describe("the side panel", () => {
  it("has a server's facts, its last log lines and a link to its page", async () => {
    await open();
    fireEvent.click(await box(/^Survival-1,/));
    const panel = screen.getByRole("complementary", { name: "Survival-1" });
    expect(panel.textContent).toContain("Static: keeps its files");
    expect(panel.textContent).toContain("9 / 50");
    expect(await within(panel).findByText(/Done \(6\.2s\)!/)).toBeTruthy();
    expect(within(panel).getByRole("link", { name: /Open/ }).getAttribute("href")).toBe("/networks/hub/services/Survival-1");
    expect(calls).toEqual([{ url: "/api/networks/hub/services/Survival-1/log", method: "GET" }]);
  });

  it("says that memory, CPU and a round are what the service last reported", async () => {
    await open();
    fireEvent.click(await box(/^BedWars-1,/));
    const reported = within(screen.getByRole("complementary")).getByText("Last reported by the service").closest("section")!;
    for (const text of ["Round running", "400 MB of 1 GB", "3.2 %", "Not live"]) expect(reported.textContent).toContain(text);
  });

  it("says of a starting server that it takes a while", async () => {
    await open();
    fireEvent.click(await box(/^BedWars-2,/));
    expect(screen.getByRole("complementary").textContent).toContain("30 to 60 seconds");
  });

  it("offers nothing that changes the network, whatever was clicked", async () => {
    await open();
    for (const name of [/^Survival-1,/, /^BedWars, /, /^Proxy-1,/, /^Players,/]) {
      fireEvent.click(await box(name));
      const panel = screen.getByRole("complementary");
      const other = within(panel)
        .getAllByRole("button")
        .map((b) => b.textContent || b.getAttribute("aria-label"));
      // A button in it opens other facts, or closes it.
      for (const label of other) expect(["Close", "Survival", "BedWars", "Proxy", "vm-1", "vm-2", "BedWars-1", "BedWars-2"]).toContain(label);
    }
    await act(async () => {});
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("does not ask for the log without the right to read it", async () => {
    await open(network(), { canReadLog: false });
    fireEvent.click(await box(/^Lobby-1,/));
    await act(async () => {});
    expect(screen.queryByText("Last log lines")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("does without the log while it cannot be read", async () => {
    log = { status: 404, body: { error: "Not found" } };
    await open();
    fireEvent.click(await box(/^Lobby-1,/));
    expect(await screen.findByText("The log cannot be read right now.")).toBeTruthy();
    expect(screen.getByRole("complementary").textContent).toContain("12 / 50");
  });

  it("links no page the user has no tab for", async () => {
    await open(network(), { tabs: ["overview", "nodes"] });
    fireEvent.click(await box(/^Lobby-1,/));
    expect(within(screen.getByRole("complementary")).queryByRole("link")).toBeNull();
  });

  it("puts what a server says into the page as text", async () => {
    const evil = '<img src=x onerror="alert(1)">';
    log = { status: 200, body: { lines: [evil, 7, { a: 1 }] } };
    const { container } = await open(network({ services: [service("Lobby-1", { motd: evil, task: evil })], tasks: [task(evil)] }));
    fireEvent.click(await box(/^Lobby-1,/));
    await waitFor(() => expect(container.querySelector("pre")?.textContent).toBe(evil));
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("complementary").textContent).toContain(`MOTD${evil}`);
  });

  it("takes the keyboard along, closes with Escape and gives it back", async () => {
    await open();
    const lobby = await box(/^Lobby-1,/);
    lobby.focus();
    fireEvent.click(lobby);
    const panel = screen.getByRole("complementary");
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Lobby-1,/);
  });

  it("goes on from a game mode to one of its servers, and says when that one is gone", async () => {
    await open();
    fireEvent.click(await box(/^BedWars, rotating/));
    fireEvent.click(within(screen.getByRole("complementary", { name: "BedWars" })).getByRole("button", { name: "BedWars-1" }));
    expect(screen.getByRole("complementary", { name: "BedWars-1" })).toBeTruthy();
    const state = network();
    await say({ ...state, services: state.services.filter((s) => s.name !== "BedWars-1") });
    expect(screen.getByRole("complementary", { name: "No longer there" }).textContent).toContain("Rotating servers go after their round");
  });
});

describe("the list", () => {
  const text = () => screen.getByRole("tabpanel").textContent!;

  it("says the same as the diagrams", async () => {
    await open();
    await choose("List");
    for (const part of ["21 online", "vm-1", "Memory 6 GB of 16 GB", "Proxy-1", "static · min. 1", "Survival-1", "9 / 50 players", "Round running", "Starting…", "BedWars-2"]) {
      expect(text()).toContain(part);
    }
    const items = within(screen.getByRole("tabpanel")).getAllByRole("listitem");
    expect(items.some((li) => li.textContent?.startsWith("Lobby-1") && li.textContent.includes("vm-1"))).toBe(true);
  });

  it("has every service of a large network", async () => {
    await open(largeNetwork());
    await choose("List");
    expect(within(screen.getByRole("tabpanel")).getAllByRole("button", { name: /^(Mode\d+|Proxy)-\d+$/ })).toHaveLength(200);
  });

  it("opens the same facts in a dialog", async () => {
    await open();
    await choose("List");
    fireEvent.click(screen.getByRole("button", { name: "Lobby-1" }));
    expect(within(await screen.findByRole("dialog", { name: "Lobby-1" })).getByText("12 / 50")).toBeTruthy();
  });
});

describe("what the page says when there is little to show", () => {
  it("no node: points to the Nodes tab", async () => {
    await open(network({ readAt: null, stale: true, problem: "NO_NODE", nodes: [], tasks: [], services: [], players: null, bridge: null }));
    expect(screen.getByText("This network has no node yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "To the nodes" }).getAttribute("href")).toBe("/networks/hub/nodes");
  });

  it("nothing read yet: says why", async () => {
    await open(network({ readAt: null, stale: true, problem: "CLOUDNET_UNREACHABLE", tasks: [], services: [], players: null, bridge: null }));
    expect(screen.getByText("Nothing is known yet")).toBeTruthy();
    expect(screen.getByText(/CloudNet does not answer on the node/)).toBeTruthy();
  });

  it("an empty network: points to the console, if the user has it", async () => {
    const empty = network({ tasks: [], services: [], players: [] });
    const page = await open(empty);
    expect(screen.getByRole("link", { name: "To the CloudNet console" }).getAttribute("href")).toBe("/networks/hub/console");
    expect(screen.getByRole("region", { name: "First steps: a proxy and a lobby" })).toBeTruthy();
    page.unmount();
    await open(empty, { tabs: ["overview", "nodes"] });
    expect(screen.getByText(/An admin of this network can create one/)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("region", { name: "First steps: a proxy and a lobby" })).toBeNull();
  });

  it("a node that is away: says since when, also while the others answer", async () => {
    await open(network({ nodes: [node(NODE_1, "vm-1"), node(NODE_2, "vm-2", { connected: false, disconnectedSince: Date.UTC(2026, 0, 2, 12) })] }));
    expect(screen.getByText(/^vm-2: Disconnected since 01\/02\/2026/)).toBeTruthy();
    fireEvent.click(await box(/^BedWars-1,/));
    expect(screen.getByRole("complementary").textContent).toContain("vm-2 is disconnected. This is what was last known.");
    await act(async () => {});
    expect(calls).toEqual([]);
  });

  it("a node whose CloudNet does not answer beside its runner: says so, and what is shown of it is old", async () => {
    await open(oneSilent());
    expect(screen.getByText(/^vm-2: Connected, but its CloudNet is down or cut off/)).toBeTruthy();
    fireEvent.click(await box(/^BedWars-1,/));
    expect(screen.getByRole("complementary").textContent).toContain("CloudNet on vm-2 is down or cut off from the network. This is what was last known.");
    await act(async () => {});
    expect(calls).toEqual([]);
    cleanup();
    await open(oneSilent());
    await choose("List");
    const items = within(screen.getByRole("tabpanel")).getAllByRole("listitem");
    expect(items.filter((li) => li.textContent?.includes("its CloudNet is down or cut off")).map((li) => li.querySelector("button")?.textContent)).toContain("BedWars-1");
  });

  it("a static service CloudNet let go of: is there as stopped, with its page, and asks for no log", async () => {
    await open(letGo());
    fireEvent.click(await box(/^Survival-2,/));
    const panel = screen.getByRole("complementary");
    expect(panel.textContent).toContain("CloudNet let go of this service when it stopped");
    expect(within(panel).getByRole("link").getAttribute("href")).toBe("/networks/hub/services/Survival-2");
    await act(async () => {});
    expect(calls).toEqual([]);
    cleanup();
    await open(letGo());
    await choose("List");
    expect(screen.getByRole("button", { name: "Creative-1" })).toBeTruthy();
  });

  it("many nodes away: says so in one note, with the first ones", async () => {
    const full = fullNetwork();
    await open({ ...full, nodes: full.nodes.map((n) => ({ ...n, connected: false })) });
    const notes = within(screen.getAllByRole("status")[0]).getAllByText(/Disconnected/);
    expect(notes).toHaveLength(1);
    expect(notes[0].textContent).toBe("vm-1: Disconnected. vm-2: Disconnected. vm-3: Disconnected. + 61 more. What runs there is greyed out and shown as it was last known.");
  });

  it("nothing read yet and its node away: does not speak of what was last known", async () => {
    await open(network({ readAt: null, stale: true, problem: "HOST_UNREACHABLE", nodes: [node(NODE_1, "vm-1", { connected: false })], tasks: [], services: [], players: null, bridge: null }));
    expect(screen.getByText("vm-1: Disconnected.")).toBeTruthy();
    expect(screen.queryByText(/last known|Connecting/)).toBeNull();
  });

  it("no node answers: says why and how old the picture is", async () => {
    await open(network({ stale: true, problem: "HOST_UNREACHABLE" }));
    expect(screen.getByText(/No node of this network is connected to the panel right now\. Shown is what was last known, as of/)).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();
  });

  it("no Bridge module: says why the numbers are missing", async () => {
    await open(network({ bridge: false, players: null, services: [service("Lobby-1", { players: null, maxPlayers: null })] }));
    expect(screen.getByText(/CloudNet's Bridge module does not answer/)).toBeTruthy();
  });

  it("the right is gone: shows the network no longer, and does not ask again", async () => {
    await open();
    const source = FakeSource.all.at(-1)!;
    await act(async () => source.end("access"));
    expect(screen.getByRole("alert").textContent).toContain("You no longer have access to this network");
    expect(screen.queryByRole("tab")).toBeNull();
    expect(source.closed).toBe(true);
    expect(FakeSource.all).toHaveLength(1);
  });

  it("open in too many tabs: keeps the last picture, and connects again only when asked to", async () => {
    vi.useFakeTimers();
    try {
      await open();
      const source = FakeSource.all.at(-1)!;
      await act(async () => source.end("replaced"));
      await act(async () => vi.advanceTimersByTime(5 * 60_000));
      expect(source.closed).toBe(true);
      // Two tabs that both came back by themselves would end each other for ever.
      expect(FakeSource.all).toHaveLength(1);
      expect(screen.getByRole("alert").textContent).toContain("open in too many tabs");
      expect(tab("Game modes")).toBeTruthy();
      expect(screen.queryByText("Live")).toBeNull();
      expect(screen.queryByText(/keeps trying/)).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Connect again" })));
      expect(FakeSource.all).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the stream ends for another reason: connects again by itself", async () => {
    vi.useFakeTimers();
    try {
      await open();
      await act(async () => FakeSource.all[0].end("login"));
      await act(async () => vi.advanceTimersByTime(2_000));
      expect(FakeSource.all).toHaveLength(2);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
