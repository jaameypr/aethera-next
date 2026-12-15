// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

// A real English `t` without the full LocaleProvider stack.
vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return {
    useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }),
  };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { SettingsTab, type ServerPlain } from "@/components/servers/tabs/SettingsTab";

const SERVER: ServerPlain = {
  _id: "s1",
  name: "Survival",
  status: "running",
  port: 25565,
  memory: 4096,
  version: "1.21.4",
  modLoader: "vanilla",
  javaVersion: "21",
  startOnBoot: false,
};

/** What was sent to the panel. */
let sent: unknown[] = [];
/** What the panel answers to a save. */
let saved: Record<string, unknown> = {};
const refresh = vi.fn();

function renderTab(status: "running" | "stopped", restartPending = false) {
  return render(
    <SettingsTab
      server={{ ...SERVER, status }}
      projectKey="proj"
      live={{ status, restartPending, refresh }}
    />,
  );
}

const ram = () => screen.getByLabelText("RAM (MB)") as HTMLInputElement;
const WAITING = "Saved changes apply with the next restart.";

async function saveWithRam(value: string) {
  fireEvent.change(ram(), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(sent).toHaveLength(1));
}

beforeEach(() => {
  sent = [];
  saved = {};
  // jsdom has none; the switch measures itself with it.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(saved);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a server's settings", () => {
  it("can be changed while the server runs", () => {
    renderTab("running");

    expect(ram().disabled).toBe(false);
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/must be stopped/i)).toBeNull();
  });

  it("show that saved changes are waiting for a restart, while they are", () => {
    renderTab("running", true);

    expect(screen.getByText(WAITING)).toBeTruthy();
  });

  it("say nothing of a restart when nothing waits", () => {
    renderTab("running", false);

    expect(screen.queryByText(WAITING)).toBeNull();
  });
});

describe("the loader of a modpack server (#138)", () => {
  const PACK = { ...SERVER, serverType: "modrinth", modLoader: undefined, resolvedLoader: undefined };
  const renderPack = (over: Partial<ServerPlain> = {}) =>
    render(<SettingsTab server={{ ...PACK, ...over }} projectKey="proj" live={{ status: "stopped", restartPending: false, refresh }} />);

  it("is a setting of a pack server, whose loader the panel could not read, and goes with the save", async () => {
    renderPack();
    const loader = screen.getByLabelText("Loader of the modpack") as HTMLSelectElement;
    expect(loader.value).toBe("");

    fireEvent.change(loader, { target: { value: "neoforge" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ proxyLoader: "neoforge" });
    // What the pack says, which its install is made from, is not the user's to set here.
    expect(sent[0]).not.toHaveProperty("resolvedLoader");
  });

  it("shows the one set here before the pack's own, and lets go of it once the pack's own is chosen again", async () => {
    renderPack({ resolvedLoader: "forge", proxyLoader: "neoforge" });
    const loader = screen.getByLabelText("Loader of the modpack") as HTMLSelectElement;
    expect(loader.value).toBe("neoforge");

    fireEvent.change(loader, { target: { value: "forge" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ proxyLoader: null });
  });

  it("shows the loader a pack has, and sends nothing of it while it is not changed", async () => {
    renderPack({ resolvedLoader: "fabric" });
    expect((screen.getByLabelText("Loader of the modpack") as HTMLSelectElement).value).toBe("fabric");

    fireEvent.change(ram(), { target: { value: "8192" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("proxyLoader");
    expect(sent[0]).not.toHaveProperty("resolvedLoader");
  });

  it("is not there for a server that is no pack", () => {
    renderTab("stopped");
    expect(screen.queryByLabelText("Loader of the modpack")).toBeNull();
  });
});

describe("saving a server's settings", () => {
  it("tells that the change applies with the next restart, when the panel says so", async () => {
    saved = { restartPending: true };
    renderTab("running");

    await saveWithRam("8192");

    expect(sent[0]).toMatchObject({ memory: 8192 });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Saved. Applies with the next restart."),
    );
    // The rest of the page learns of it without waiting for its next look.
    expect(refresh).toHaveBeenCalled();
  });

  it("just confirms when nothing has to be restarted", async () => {
    saved = { restartPending: false };
    renderTab("stopped");

    await saveWithRam("8192");

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Settings saved"));
  });
});

describe("a save the panel refuses", () => {
  it.each([
    ["SERVER_CHANGED", "The server was changed in the meantime. Reload the page and try again."],
    ["SERVER_MOVING", "The server is being moved. Try again when that is done."],
  ])("says %s in the user's words, not the panel's English", async (code, text) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({ error: "raw server text", code }, { status: 409 });
      }),
    );
    renderTab("stopped");

    await saveWithRam("8192");

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(text));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows the panel's text for a refusal without words of its own", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({ error: "Port 25600 is already used by another server", code: "PORT_IN_USE" }, { status: 409 });
      }),
    );
    renderTab("stopped");

    await saveWithRam("8192");

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Port 25600 is already used by another server"));
  });
});

describe("the settings of a routed server", () => {
  const HOST = {
    id: "65f0000000000000000000a1",
    name: "Node 1",
    address: "203.0.113.5",
    playersDomain: "node1.mc.example.com",
    routing: "on" as const,
  };

  function renderRouted(routingHost = HOST) {
    return render(
      <SettingsTab
        server={{ ...SERVER, status: "stopped", identifier: "survival", route: { name: "survival" } }}
        projectKey="proj"
        live={{ status: "stopped", restartPending: false, refresh }}
        routingHost={routingHost}
      />,
    );
  }

  it("has the Connection section in place of the port field, and saves without a port", async () => {
    renderRouted();

    expect(screen.getByText("Players connect to survival.node1.mc.example.com.")).toBeTruthy();
    // The only port field is the one of the switch.
    expect(document.getElementById("s-port")).toBeNull();

    await saveWithRam("2048");
    expect(sent[0]).not.toHaveProperty("port");
  });

  it("keeps the port field and offers the switch for a server on its own port", async () => {
    render(
      <SettingsTab
        server={{ ...SERVER, status: "stopped", identifier: "survival", port: 30001 }}
        projectKey="proj"
        live={{ status: "stopped", restartPending: false, refresh }}
        routingHost={HOST}
      />,
    );

    expect(document.getElementById("s-port")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch to “by name”" })).toBeTruthy();
    await saveWithRam("2048");
    expect(sent[0]).toHaveProperty("port", 30001);
  });
});
