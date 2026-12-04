// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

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

import { ConfigurationTab } from "@/components/servers/tabs/ConfigurationTab";

type Entry = { key: string; value: string; locked?: true; staged?: true };

const ENTRIES: Entry[] = [
  { key: "motd", value: "A Minecraft Server" },
  { key: "max-players", value: "20" },
  { key: "difficulty", value: "normal" },
  { key: "pvp", value: "true" },
  { key: "server-port", value: "25565", locked: true },
  { key: "rcon.password", value: "", locked: true },
  { key: "some-mod-setting", value: "on" },
  { key: "allow-flight", value: "false" },
];

const GROUPS = [
  { kind: "server", name: "", files: [{ path: "bukkit.yml", size: 120 }] },
  { kind: "mod", name: "jei", files: [{ path: "config/jei-client.toml", size: 2048 }] },
];

/** What the panel answers. */
let properties: { source: "file" | "seed"; staged: boolean; entries: Entry[] };
let groups: typeof GROUPS;
let applied: "file" | "seed" | "staged";
let restartNeeded: boolean;
/** What was sent to the panel, as "METHOD url" with its body. */
let sent: { to: string; body: unknown }[] = [];
const refresh = vi.fn();

function renderTab(status: "running" | "stopped" = "stopped", restartPending = false) {
  return render(
    <ConfigurationTab serverId="s1" live={{ status, restartPending, refresh }} />,
  );
}

/** Renders the tab and waits until the properties are there. */
async function openTab(status: "running" | "stopped" = "stopped", restartPending = false) {
  renderTab(status, restartPending);
  await screen.findByLabelText("MOTD");
}

const WAITING = "Saved changes apply with the next restart.";
const saveButton = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

beforeEach(() => {
  properties = { source: "file", staged: false, entries: ENTRIES };
  groups = GROUPS;
  applied = "file";
  restartNeeded = false;
  sent = [];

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
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method !== "GET") sent.push({ to: `${method} ${url}`, body: JSON.parse(String(init?.body)) });

      if (url === "/api/servers/s1/properties") {
        return Response.json(method === "GET" ? properties : { applied });
      }
      if (url === "/api/servers/s1/config-files") {
        return Response.json(method === "GET" ? groups : { restartNeeded });
      }
      if (url.startsWith("/api/servers/s1/config-files?path=")) {
        return Response.json({ content: "# JEI\nenabled = true\n" });
      }
      return Response.json({ error: "unexpected request" }, { status: 500 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the server's properties", () => {
  it("are every key of the server's file, not a fixed selection", async () => {
    await openTab();

    expect((screen.getByLabelText("MOTD") as HTMLInputElement).value).toBe("A Minecraft Server");
    expect((screen.getByLabelText("Max Players") as HTMLInputElement).value).toBe("20");
    // Keys the panel has no name for are there under their own.
    expect((screen.getByLabelText("some-mod-setting") as HTMLInputElement).value).toBe("on");
    expect(screen.getByLabelText("allow-flight").getAttribute("aria-checked")).toBe("false");
  });

  it("can be changed while the server runs", async () => {
    await openTab("running");

    expect((screen.getByLabelText("MOTD") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("some-mod-setting") as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByText(/must be stopped/i)).toBeNull();
  });

  it("show what the panel sets itself, locked", async () => {
    await openTab();

    expect((screen.getByLabelText("server-port") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("rcon.password") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getAllByText("Set by the panel").length).toBe(2);
  });

  it("have nothing to save until one is changed", async () => {
    await openTab();

    expect(saveButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Max Players"), { target: { value: "50" } });

    expect(saveButton().disabled).toBe(false);
  });

  it("are saved one by one: only what was changed is sent", async () => {
    await openTab();

    fireEvent.change(screen.getByLabelText("Max Players"), { target: { value: "50" } });
    fireEvent.click(screen.getByLabelText("allow-flight"));
    fireEvent.click(saveButton());

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      to: "PUT /api/servers/s1/properties",
      body: { "max-players": "50", "allow-flight": "true" },
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Configuration saved"));
  });

  it("tell that a change waits for the restart when the server is running", async () => {
    applied = "staged";
    await openTab("running");

    fireEvent.change(screen.getByLabelText("MOTD"), { target: { value: "Hello" } });
    fireEvent.click(saveButton());

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Saved. Applies with the next restart."),
    );
    // The rest of the page learns of it without waiting for its next look.
    expect(refresh).toHaveBeenCalled();
  });

  it("show that saved changes are waiting for a restart, while they are", async () => {
    properties = { ...properties, staged: true };
    await openTab("running", true);

    expect(screen.getByText(WAITING)).toBeTruthy();
  });

  it("say nothing of a restart when nothing waits", async () => {
    await openTab("running");

    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("explain a server that has not created its file yet", async () => {
    properties = { source: "seed", staged: false, entries: [{ key: "motd", value: "Hi" }] };
    await openTab();

    expect(screen.getByText(/has not created its server\.properties yet/i)).toBeTruthy();
  });

  it("can be narrowed to what is typed into the filter", async () => {
    await openTab();

    fireEvent.change(screen.getByPlaceholderText("Filter settings…"), {
      target: { value: "flight" },
    });

    expect(screen.queryByLabelText("some-mod-setting")).toBeNull();
    expect(screen.getByLabelText("allow-flight")).toBeTruthy();
  });

  it("say so when the panel refuses a change", async () => {
    await openTab();
    vi.mocked(fetch).mockImplementationOnce(async () =>
      Response.json({ error: '"motd" cannot be that' }, { status: 400 }),
    );

    fireEvent.change(screen.getByLabelText("MOTD"), { target: { value: "Hello" } });
    fireEvent.click(saveButton());

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('"motd" cannot be that'));
  });
});

describe("the configuration of mods and plugins", () => {
  it("is listed by file, grouped by what it belongs to", async () => {
    await openTab();

    expect(await screen.findByRole("button", { name: /config\/jei-client\.toml/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /bukkit\.yml/ })).toBeTruthy();
    expect(screen.getByText("jei")).toBeTruthy();
  });

  it("opens a file as text and saves what was typed", async () => {
    restartNeeded = true;
    await openTab("running");

    fireEvent.click(await screen.findByRole("button", { name: /config\/jei-client\.toml/ }));
    const dialog = await screen.findByRole("dialog");
    const editor = (await within(dialog).findByRole("textbox")) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("# JEI\nenabled = true\n"));

    fireEvent.change(editor, { target: { value: "# JEI\nenabled = false\n" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      to: "PUT /api/servers/s1/config-files",
      body: { path: "config/jei-client.toml", content: "# JEI\nenabled = false\n" },
    });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Saved. Applies with the next restart."),
    );
    expect(refresh).toHaveBeenCalled();
  });

  it("says so when the server has none", async () => {
    groups = [];
    await openTab();

    expect(
      await screen.findByText("No configuration files of mods or plugins were found."),
    ).toBeTruthy();
  });
});
