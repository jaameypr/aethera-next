// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { RouterState } from "@/components/admin/router-state";

// The router line of a host: its states, and what a restart does to it.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

type View = React.ComponentProps<typeof RouterState>["view"];
const state = (over: Record<string, unknown> = {}) => ({
  router: "running",
  current: true,
  startedAt: 1,
  detail: null,
  routes: [{ name: "a", live: true }],
  networks: 1,
  ...over,
});
const view = (over: Record<string, unknown> | null = {}, routing = "on", online = true): View =>
  ({ domain: "mc.example.com", routing, online, state: over === null ? null : state(over) }) as unknown as View;

let answer: () => Response;
beforeEach(() => {
  toast.success.mockReset();
  toast.error.mockReset();
  answer = () => Response.json({ state: state() });
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (v: View) => <RouterState hostId="n1" hostName="berlin" view={v} />;

describe("the router line", () => {
  it("says the router is not running when it is stopped, missing or its name is taken", () => {
    for (const router of ["stopped", "missing", "name-taken"]) {
      const { unmount } = render(show(view({ router })));
      expect(screen.getByText("Router is not running. Servers reached by name cannot be joined.")).toBeTruthy();
      unmount();
    }
  });

  it("says a node needs an update, and shows nothing when routing is off", () => {
    const { unmount } = render(show(view({}, "needs-update")));
    expect(screen.getByText("Routing needs a newer runner on this node. Update the runner first.")).toBeTruthy();
    unmount();
    const off = render(show(view({}, "off")));
    expect(off.container.textContent).toBe("");
  });

  it("does not blame the node being offline when it is online and nothing is known", () => {
    render(show(view(null)));
    expect(screen.getByText("Router state unknown.")).toBeTruthy();
    expect(screen.queryByText(/the node is offline/)).toBeNull();
  });

  it("says that another host has the router, not that an update is ready", () => {
    const { unmount } = render(show(view({ current: false, detail: "The router on this machine belongs to another Aethera host (abc)" })));
    expect(screen.getByText(/Another Aethera host that shares this machine's Docker has the router\./)).toBeTruthy();
    expect(screen.queryByText("A router update is ready.")).toBeNull();
    expect(screen.getByText(/belongs to another Aethera host \(abc\)/).closest("details")).not.toBeNull();
    unmount();
    render(show(view({ current: false })));
    expect(screen.getByText("A router update is ready.")).toBeTruthy();
  });

  it("names 'another program' for a busy port, and folds Docker's own words out", () => {
    render(show(view({ router: "waiting-port", detail: "driver failed programming external connectivity: Bind for 0.0.0.0:25565 failed" })));
    expect(screen.getByText("Router waits: port 25565 is in use (another program).")).toBeTruthy();
    const details = screen.getByText(/driver failed programming/);
    expect(details.closest("details")).not.toBeNull();
    expect(details.closest("details")?.open).toBe(false);
  });
});

describe("restarting the router", () => {
  const restart = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Restart router" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restart router" }));
  };

  it("shows the restart's answer until a newer view arrives, and then follows the view (B-I2)", async () => {
    answer = () => Response.json({ state: state({ routes: [{ name: "a", live: true }, { name: "b", live: true }] }) });
    const first = view({ router: "stopped" });
    const { rerender } = render(show(first));
    expect(screen.getByText("Router is not running. Servers reached by name cannot be joined.")).toBeTruthy();

    await restart();
    await screen.findByText("Router runs · 2 addresses");

    // A later poll that finds it crashing again wins over the restart's answer.
    rerender(show(view({ router: "restarting", detail: "boom" })));
    await screen.findByText("Router keeps restarting.");
    expect(screen.queryByText("Router runs · 2 addresses")).toBeNull();
  });

  it("says in the user's words that the host has no domain or must be updated (ROUTING_OFF)", async () => {
    answer = () => Response.json({ error: "Routing is off on this host", code: "ROUTING_OFF" }, { status: 409 });
    render(show(view()));
    await restart();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error.mock.calls[0][0]).toContain("no players' domain, or its runner needs an update");
  });

  it("says in the user's words that the node cannot be reached (HOST_UNREACHABLE)", async () => {
    answer = () => Response.json({ error: "The node cannot be reached right now", code: "HOST_UNREACHABLE" }, { status: 502 });
    render(show(view()));
    await restart();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This host cannot be reached right now."));
  });
});
