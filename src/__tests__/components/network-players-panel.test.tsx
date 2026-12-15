// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { toast } from "sonner";
import { NetworkPlayersPanel } from "@/components/networks/network-players-panel";
import { en } from "@/lib/i18n/locales/en";

// The Players tab: the list for everyone who sees the network, kick and send
// only for who may (canAct, from the server); names are text, never markup.

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace, refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const ANNA = "069a79f4-44e9-4726-a5be-fca90e38aaf5";
const player = (uniqueId: string, name: string, server = "Lobby-1") => ({ uniqueId, name, proxy: "Proxy-1", server, onlineSince: 1 });
const base = {
  bridge: true,
  stale: false,
  readAt: 1,
  problem: null,
  servers: [
    { name: "Lobby-1", task: "Lobby" },
    { name: "Survival-1", task: "Survival" },
  ],
  canAct: true,
};

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let calls: { key: string; body?: unknown }[];
let answer: Record<string, unknown>;

beforeEach(() => {
  replace.mockReset();
  vi.clearAllMocks();
  calls = [];
  answer = { ...base, players: [player(ANNA, "Anna"), player("11111111-2222-4333-8444-555555555555", "Bert", "Survival-1")] };
  routes = { "GET /api/networks/lobby/players": () => ({ status: 200, body: answer }) };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => cleanup());

describe("the Players tab", () => {
  it("lists who is online with proxy and server", async () => {
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    expect(screen.getAllByTestId("network-player-row")).toHaveLength(2);
    expect(screen.getByText("2 online")).toBeTruthy();
    expect(screen.getAllByText("Proxy-1")).toHaveLength(2);
  });

  it("shows a name as text, never as markup", async () => {
    answer.players = [player(ANNA, '<img src=x onerror="alert(1)">')];
    const { container } = render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText('<img src=x onerror="alert(1)">');
    expect(container.querySelector("img")).toBeNull();
  });

  it("draws no kick or send for a viewer", async () => {
    answer.canAct = false;
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    expect(screen.queryByRole("button", { name: /Kick/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Send/ })).toBeNull();
  });

  it("searches by name, proxy and server, and says when nothing matches", async () => {
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "survival" } });
    expect(screen.getAllByTestId("network-player-row")).toHaveLength(1);
    expect(screen.getByText("1 of 2 match")).toBeTruthy();
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(screen.getByText("No player matches your search.")).toBeTruthy();
  });

  it("explains an empty network", async () => {
    answer.players = [];
    render(<NetworkPlayersPanel networkKey="lobby" />);
    expect(await screen.findByText("Nobody is online")).toBeTruthy();
  });

  it("explains the missing Bridge module instead of showing an empty list", async () => {
    answer = { ...base, bridge: false, players: null };
    render(<NetworkPlayersPanel networkKey="lobby" />);
    expect(await screen.findByText("The player list needs CloudNet's Bridge module")).toBeTruthy();
    expect(screen.queryByText("Nobody is online")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("says that it is being loaded", async () => {
    const { container } = render(<NetworkPlayersPanel networkKey="lobby" />);
    expect(container.textContent).toContain("Loading players…");
    await screen.findByText("Anna");
    expect(screen.queryByText("Loading players…")).toBeNull();
  });

  it("draws 100 of 500 players at first, and more on request", async () => {
    answer.players = Array.from({ length: 500 }, (_, i) => player(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, `P${String(i).padStart(3, "0")}`));
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("P000");
    expect(screen.getAllByTestId("network-player-row")).toHaveLength(100);
    fireEvent.click(screen.getByRole("button", { name: "Show 400 more" }));
    expect(screen.getAllByTestId("network-player-row")).toHaveLength(200);
  });

  it("kicks with the reason, trimmed", async () => {
    routes[`POST /api/networks/lobby/players/${ANNA}/kick`] = () => ({ status: 200, body: { player: { id: ANNA, name: "Anna" } } });
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    fireEvent.click(screen.getByRole("button", { name: "Kick Anna" }));
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "  AFK  " } });
    fireEvent.click(within_dialog("Kick"));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith("POST") && c.key.endsWith("/kick"))).toBe(true));
    expect(calls.find((c) => c.key.endsWith("/kick"))?.body).toEqual({ reason: "AFK" });
  });

  it("says plainly when the player left meanwhile", async () => {
    routes[`POST /api/networks/lobby/players/${ANNA}/kick`] = () => ({ status: 404, body: { error: "x", code: "PLAYER_NOT_FOUND" } });
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    fireEvent.click(screen.getByRole("button", { name: "Kick Anna" }));
    fireEvent.click(within_dialog("Kick"));
    expect(await screen.findByText("That player is not online any more.")).toBeTruthy();
  });

  it("does not call a kick done that nobody saw the end of", async () => {
    routes[`POST /api/networks/lobby/players/${ANNA}/kick`] = () => ({ status: 200, body: { player: { id: ANNA, name: "Anna" }, outcome: "unknown" } });
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    fireEvent.click(screen.getByRole("button", { name: "Kick Anna" }));
    fireEvent.click(within_dialog("Kick"));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("did not say in time whether it was done")));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("offers no kick and no send while the list is old, also in a question that is open, and says why", async () => {
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    fireEvent.click(screen.getByRole("button", { name: "Kick Anna" }));
    answer = { ...answer, stale: true, problem: "CLOUDNET_UNREACHABLE" };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getAllByRole("status")[0].textContent).toMatch(/CloudNet does not answer on the node.*This is the list as of/));
    const disabled = (name: string) => (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
    expect([disabled("Kick Anna"), disabled("Send Anna"), (within_dialog("Kick") as HTMLButtonElement).disabled]).toEqual([true, true, true]);
    fireEvent.keyDown(screen.getByLabelText("Reason (optional)"), { key: "Enter" });
    expect(screen.getByRole("dialog").textContent).toContain("Nobody can be kicked or sent until CloudNet answers again");
    expect(calls.some((c) => c.key.startsWith("POST"))).toBe(false);
  });

  it("names the problem of a list that could not be read, though the rest could", async () => {
    answer.problem = "CLOUDNET_ANSWER";
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    expect(screen.getAllByRole("status")[0].textContent).toBe(en.networkState.errors.cloudnetAnswer);
    expect((screen.getByRole("button", { name: "Kick Anna" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says how many are online, and that not all of them are listed", async () => {
    answer.online = 700;
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    expect(screen.getByText("700 online · Only 2 of them are listed and can be searched.")).toBeTruthy();
  });

  it("sends a player to the chosen server", async () => {
    routes[`POST /api/networks/lobby/players/${ANNA}/send`] = () => ({ status: 200, body: {} });
    render(<NetworkPlayersPanel networkKey="lobby" />);
    await screen.findByText("Anna");
    fireEvent.click(screen.getByRole("button", { name: "Send Anna" }));
    fireEvent.change(screen.getByLabelText("Server"), { target: { value: "Survival-1" } });
    fireEvent.click(within_dialog("Send"));
    await waitFor(() => expect(calls.some((c) => c.key.endsWith("/send"))).toBe(true));
    expect(calls.find((c) => c.key.endsWith("/send"))?.body).toEqual({ target: "Survival-1" });
  });
});

/** The dialog's own confirm button (the row's has a longer name). */
function within_dialog(name: string): HTMLElement {
  const dialog = screen.getByRole("dialog");
  return Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.trim() === name) as HTMLElement;
}
