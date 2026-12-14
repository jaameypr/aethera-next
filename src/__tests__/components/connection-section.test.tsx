// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const actions = vi.hoisted(() => ({ checkRouteNameAction: vi.fn() }));
vi.mock("@/app/(app)/actions/servers", () => actions);

const refresh = vi.hoisted(() => vi.fn());

import {
  ConnectionSection,
  liveRoute,
  type ConnectionHost,
  type ConnectionServer,
} from "@/components/servers/tabs/connection-section";

const HOST: ConnectionHost = {
  id: "65f0000000000000000000a1",
  name: "Node 1",
  address: "203.0.113.5",
  playersDomain: "node1.mc.example.com",
  routing: "on",
};
const ROUTED: ConnectionServer = {
  id: "s1",
  identifier: "survival",
  status: "stopped",
  port: 25565,
  route: { name: "survival" },
  serverType: "paper",
};
const OWN_PORT: ConnectionServer = { ...ROUTED, port: 30001, route: null };

let sent: { url: string; body: unknown }[] = [];
let answer: () => Response = () => Response.json({});

function renderSection(server: ConnectionServer, host: ConnectionHost = HOST) {
  return render(<ConnectionSection projectKey="proj" server={server} host={host} />);
}

beforeEach(() => {
  sent = [];
  answer = () => Response.json({});
  actions.checkRouteNameAction.mockResolvedValue(true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return answer();
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the Connection section of a routed server", () => {
  it("shows name.domain without a port", () => {
    renderSection(ROUTED);

    expect(screen.getByText("Connection")).toBeTruthy();
    expect(screen.getByText("Players connect to survival.node1.mc.example.com.")).toBeTruthy();
    expect((screen.getByLabelText("Name in the address") as HTMLInputElement).value).toBe("survival");
  });

  it("switches a stopped server to its own port after saying the old address stops working", async () => {
    renderSection(ROUTED);

    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "30005" } });
    expect(
      screen.getByText("From the next start, players connect to 203.0.113.5:30005, and survival.node1.mc.example.com stops working."),
    ).toBeTruthy();
    expect(screen.getByText("Port 25565 belongs to the router on this host.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to own port" }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ url: "/api/servers/s1/routing", body: { mode: "port", port: 30005 } });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("starts the own-port field at 25566 and refuses the router's 25565 on a routing host", () => {
    renderSection(ROUTED);
    const field = screen.getByLabelText("Port") as HTMLInputElement;
    expect(field.value).toBe("25566");
    const button = screen.getByRole("button", { name: "Switch to own port" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);

    fireEvent.change(field, { target: { value: "25565" } });
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Port 25565 belongs to the router on this host.")).toBeTruthy();
  });

  it("renames a running server after saying players must use the new address", async () => {
    renderSection({ ...ROUTED, status: "running" });

    fireEvent.change(screen.getByLabelText("Name in the address"), { target: { value: "lobby" } });
    expect(
      screen.getByText("Players who saved survival.node1.mc.example.com must use lobby.node1.mc.example.com from now on."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toEqual({ mode: "routed", name: "lobby" });
  });

  it("says 'Stop the server to switch' for a running server and offers no switch", () => {
    renderSection({ ...ROUTED, status: "running" });

    expect(screen.getByText("Stop the server to switch.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Switch to own port" })).toBeNull();
  });

  it("shows a refusal in the user's language, and the full-host text", async () => {
    answer = () => Response.json({ error: "x", code: "ROUTES_FULL" }, { status: 409 });
    renderSection(OWN_PORT);
    fireEvent.click(screen.getByRole("button", { name: "Switch to “by name”" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This host already routes 1000 servers by name; it takes no more."),
    );

    answer = () => Response.json({ error: "x", code: "SERVER_RUNNING" }, { status: 409 });
    fireEvent.click(screen.getByRole("button", { name: "Switch to “by name”" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Stop the server first: it can only be switched while it is stopped.",
      ),
    );
  });
});

describe("every refusal of the switch has a text (B-I4)", () => {
  const CASES: [string, string][] = [
    ["ROUTE_NAME_TAKEN", "Another server of this host has that name."],
    ["ROUTE_NAME_INVALID", "A name is 1 to 63 letters, digits or dashes."],
    ["SERVER_MOVING", "The server is being moved. Try again when that is done."],
    // Its ports changed between the page's look and the switch (another tab, another process).
    ["SERVER_CHANGED", "The server was changed in the meantime. Reload the page and try again."],
    ["HOST_UNREACHABLE", "This host cannot be reached right now."],
    ["ROUTING_NEEDS_UPDATE", "Routing needs a newer runner on this host. Update the runner first."],
    // True for a host without a domain and for one that needs an update.
    ["ROUTING_OFF", "no players' domain, or its runner needs an update"],
  ];
  for (const [code, text] of CASES) {
    it(`shows ${code} in the user's words`, async () => {
      answer = () => Response.json({ error: "raw server text", code }, { status: 409 });
      renderSection(OWN_PORT);
      fireEvent.click(screen.getByRole("button", { name: "Switch to “by name”" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      const shown = toast.error.mock.calls.at(-1)?.[0] as string;
      expect(shown).not.toBe("raw server text");
      expect(shown).toContain(text);
    });
  }
});

describe("what happens to the players' addresses", () => {
  const running = (route: ConnectionServer["route"], serverType = "fabric") =>
    renderSection({ ...ROUTED, status: "running", route, serverType });

  it("says the real addresses arrive when the running container takes the PROXY header", () => {
    running({ name: "survival", proxy: "paper" }, "paper");
    expect(screen.getByText("Players' real addresses reach the server.")).toBeTruthy();
  });

  it("says why a running server sees the router's address: loader, no mod, Modrinth away", () => {
    const text = (why: string, type: string) => {
      cleanup();
      running({ name: "survival", proxy: "none", why }, type);
      return screen.getByText(/The server sees the router's address/).textContent;
    };

    expect(text("loader", "purpur")).toContain("Purpur cannot take the addresses from the router.");
    expect(text("no-mod", "fabric")).toContain("There is no mod for this version that does it.");
    expect(text("modrinth-away", "fabric")).toContain(
      "Modrinth could not be reached; the next start tries again.",
    );
  });

  it("does not read the kind of a stopped server: it says what the next start does", () => {
    renderSection({ ...ROUTED, status: "stopped", route: { name: "survival", proxy: "none", why: "loader" } });
    expect(screen.queryByText(/The server sees the router's address/)).toBeNull();
    expect(
      screen.getByText("From the next start, the server takes players' real addresses from the router if this version can."),
    ).toBeTruthy();

    cleanup();
    renderSection({ ...ROUTED, status: "stopped", serverType: "purpur", route: { name: "survival", proxy: "paper" } });
    expect(screen.queryByText("Players' real addresses reach the server.")).toBeNull();
    expect(screen.getByText(/^From the next start: The server sees the router's address/)).toBeTruthy();
  });
});

describe("the Connection section of a server on its own port", () => {
  it("offers 'by name' on a host that can route, and sends the name", async () => {
    renderSection(OWN_PORT);

    expect(screen.getByText("Connection")).toBeTruthy();
    expect(
      screen.getByText("From the next start, players connect to survival.node1.mc.example.com, and 203.0.113.5:30001 stops working."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to “by name”" }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toEqual({ mode: "routed", name: "survival" });
  });

  it("offers 'by name' only on a host that can route", () => {
    const none = renderSection(OWN_PORT, { ...HOST, playersDomain: null, routing: "off" });
    expect(none.container.textContent).toBe("");

    cleanup();
    const old = renderSection(OWN_PORT, { ...HOST, routing: "needs-update" });
    expect(old.container.textContent).toBe("");
  });

  it("says to stop the server first when it runs", () => {
    renderSection({ ...OWN_PORT, status: "running" });

    expect(screen.getByText("Stop the server to switch.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Switch to “by name”" })).toBeNull();
  });
});

describe("the name check while typing", () => {
  it("asks for the server's own host, as someone who may change this server's settings", async () => {
    renderSection({ ...ROUTED, status: "running" });

    fireEvent.change(screen.getByLabelText("Name in the address"), { target: { value: "lobby" } });

    await waitFor(() => expect(actions.checkRouteNameAction).toHaveBeenCalled(), { timeout: 2000 });
    // The server, not a host: the panel takes the host from the server and checks the user's right to its settings.
    expect(actions.checkRouteNameAction).toHaveBeenLastCalledWith({ projectKey: "proj", name: "lobby", serverId: "s1" });
  });

  it("says a taken name before the save", async () => {
    actions.checkRouteNameAction.mockResolvedValue(false);
    renderSection({ ...ROUTED, status: "running" });

    fireEvent.change(screen.getByLabelText("Name in the address"), { target: { value: "lobby" } });

    await screen.findByText("This name is taken on this host.", undefined, { timeout: 2000 });
  });
});

describe("the old address of a server on a host without an address", () => {
  const LOCAL: ConnectionHost = { id: "local", name: "", address: null, playersDomain: "mc.example.com", routing: "on" };

  it("names this machine, not an empty host, when an own-port server switches to a name", () => {
    renderSection(OWN_PORT, LOCAL);

    expect(
      screen.getByText("From the next start, players connect to survival.mc.example.com, and port 30001 on this machine stops working."),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain(" :30001");
  });

  it("names this machine for the own port a routed server switches to", () => {
    renderSection(ROUTED, LOCAL);

    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "30005" } });
    expect(
      screen.getByText("From the next start, players connect to port 30005 on this machine, and survival.mc.example.com stops working."),
    ).toBeTruthy();
  });

  it("names the node when the node has no address", () => {
    renderSection(OWN_PORT, { ...HOST, address: null });

    expect(
      screen.getByText("From the next start, players connect to survival.node1.mc.example.com, and port 30001 on Node 1 stops working."),
    ).toBeTruthy();
  });
});

describe("the line follows the live status, not the page's render (S-M2)", () => {
  it("takes the kind of PROXY the status reports, and keeps the page's when it reports none", () => {
    const rendered = { name: "survival", proxy: "paper" };
    expect(liveRoute(rendered, {})).toBe(rendered);
    expect(liveRoute(rendered, { routeProxy: { proxy: "none", why: "loader" } })).toEqual({
      name: "survival",
      proxy: "none",
      why: "loader",
    });
    expect(liveRoute(null, { routeProxy: { proxy: "paper" } })).toBeNull();
    expect(liveRoute(undefined, {})).toBeNull();
  });

  it("says the router's address is seen once the status says the new start has no PROXY", () => {
    const route = liveRoute({ name: "survival", proxy: "paper" }, { routeProxy: { proxy: "none", why: "loader" } });
    renderSection({ ...ROUTED, status: "running", route, serverType: "purpur" });
    expect(screen.getByText(/The server sees the router's address for every player/)).toBeTruthy();
    expect(screen.queryByText("Players' real addresses reach the server.")).toBeNull();
  });
});
