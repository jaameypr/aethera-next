// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import type { ReactNode } from "react";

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

// The charts open a live connection; not what these tests are about.
vi.mock("@/components/servers/MetricsCharts", () => ({
  default: () => null,
  useMetricsStream: () => ({ points: [], connected: false }),
}));

import { OverviewTab, type ServerPlain } from "@/components/servers/tabs/OverviewTab";

const SERVER: ServerPlain = {
  _id: "s1",
  name: "Survival",
  identifier: "survival",
  status: "running",
  runtime: "minecraft",
  version: "latest",
  port: 25565,
  memory: 4096,
  image: "itzg/minecraft-server",
  tag: "java21",
  access: [],
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** What was sent to the panel, in order; the method only where it is not a POST. */
let sent: { action: string; body: unknown; method?: string }[] = [];
/** What the panel answers; replaced per test. */
let answer: (action: string, body: unknown) => Response;

/** What the page's status hook was told. */
const answered = vi.fn();
const begin = vi.fn((_transitional: "starting" | "stopping") => answered);
const refresh = vi.fn();

interface Plan {
  at: string;
  hard: boolean;
  announce: boolean;
  message?: string;
}

function renderTab(
  status: "running" | "stopped" = "running",
  restartPending = false,
  scheduledRestart?: Plan,
  canUseConsole = true,
) {
  return render(
    <OverviewTab
      server={SERVER}
      projectKey="proj"
      live={{ status, restartPending, scheduledRestart, begin, refresh }}
      canUseConsole={canUseConsole}
    />,
  );
}

const mainButton = (name: string) => screen.getByRole("button", { name });
const dialog = () => screen.getByRole("dialog");
const choose = (name: string) =>
  fireEvent.click(within(dialog()).getByRole("button", { name }));

/** The panel has a newer Minecraft release than the one the server runs. */
function updateAvailable(action: string) {
  answer = (asked, body) =>
    asked === action && !(body as { versionAction?: string }).versionAction
      ? Response.json(
          { error: "Update available", code: "VERSION_UPDATE_AVAILABLE", current: "1.21.4", latest: "1.21.5" },
          { status: 409 },
        )
      : Response.json({ status: "ok" }, { status: 202 });
}

beforeEach(() => {
  sent = [];
  answer = () => Response.json({ status: "ok" }, { status: 202 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const action = String(url).replace("/api/servers/s1/", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const method = init?.method ?? "GET";
      sent.push({ action, body, ...(method === "POST" ? {} : { method }) });
      return answer(action, body);
    }),
  );
  // The menu next to Restart is positioned by a library that measures.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("stopping a server from the overview", () => {
  it("asks how to stop, and sends nothing until that is answered", () => {
    renderTab();

    fireEvent.click(mainButton("Stop"));

    expect(within(dialog()).getByRole("heading", { name: "Stop server" })).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Hard stop" })).toBeTruthy();
    expect(sent).toEqual([]);
    expect(begin).not.toHaveBeenCalled();
  });

  it("says what each way of stopping does to the container", () => {
    renderTab();
    fireEvent.click(mainButton("Stop"));

    const normal = within(dialog()).getByRole("button", { name: "Stop" });
    const hard = within(dialog()).getByRole("button", { name: "Hard stop" });

    expect(normal.textContent).toMatch(/keeps its container/);
    expect(hard.textContent).toMatch(/removes its container/);
  });

  it("a normal stop shuts the server down and keeps the container", async () => {
    renderTab();
    fireEvent.click(mainButton("Stop"));

    choose("Stop");

    await waitFor(() => expect(sent.map((s) => s.action)).toEqual(["soft-stop"]));
    expect(begin).toHaveBeenCalledWith("stopping");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(answered).toHaveBeenCalledWith(true));
  });

  it("a hard stop removes the container", async () => {
    renderTab();
    fireEvent.click(mainButton("Stop"));

    choose("Hard stop");

    await waitFor(() => expect(sent.map((s) => s.action)).toEqual(["stop"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("cancelling leaves the server alone", () => {
    renderTab();
    fireEvent.click(mainButton("Stop"));

    choose("Cancel");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toEqual([]);
    expect(begin).not.toHaveBeenCalled();
  });

  it("has one Stop button: the hard stop is no longer behind a second, unlabelled one", () => {
    renderTab();

    const names = screen
      .getAllByRole("button")
      .map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim());

    // Every button says what it is; the arrow next to Restart plans one for later.
    expect(names).toEqual(["Start", "Stop", "Restart", "More ways to restart"]);
  });

  it("reports a stop the panel refuses, and takes the status back", async () => {
    answer = () => Response.json({ error: "A backup is running" }, { status: 409 });
    renderTab();
    fireEvent.click(mainButton("Stop"));

    choose("Stop");

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A backup is running"));
    expect(answered).toHaveBeenCalledWith(false);
  });

  it("cannot be asked for while the server is not running", () => {
    renderTab("stopped");

    expect((mainButton("Stop") as HTMLButtonElement).disabled).toBe(true);
    expect((mainButton("Restart") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("restarting a server from the overview", () => {
  it("asks how to restart, and sends nothing until that is answered", () => {
    renderTab();

    fireEvent.click(mainButton("Restart"));

    expect(within(dialog()).getByRole("heading", { name: "Restart server" })).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Restart" })).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Hard restart" })).toBeTruthy();
    expect(sent).toEqual([]);
  });

  it("says that a hard restart builds the container again, and what that is for", () => {
    renderTab();
    fireEvent.click(mainButton("Restart"));

    const hard = within(dialog()).getByRole("button", { name: "Hard restart" });

    expect(hard.textContent).toMatch(/Removes the container and builds it again/);
    expect(hard.textContent).toMatch(/Minecraft version/);
    expect(hard.textContent).toMatch(/modpack update/);
  });

  it("a normal restart starts the same container again", async () => {
    renderTab();
    fireEvent.click(mainButton("Restart"));

    choose("Restart");

    await waitFor(() => expect(sent.map((s) => s.action)).toEqual(["restart"]));
    expect(begin).toHaveBeenCalledWith("stopping");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a hard restart has the container removed and built again", async () => {
    renderTab();
    fireEvent.click(mainButton("Restart"));

    choose("Hard restart");

    await waitFor(() => expect(sent).toEqual([{ action: "recreate", body: {} }]));
  });

  it("cancelling leaves the server alone", () => {
    renderTab();
    fireEvent.click(mainButton("Restart"));

    choose("Cancel");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe("a newer Minecraft version on a hard restart", () => {
  async function hardRestartWithUpdateAvailable() {
    updateAvailable("recreate");
    renderTab();
    fireEvent.click(mainButton("Restart"));
    choose("Hard restart");
    await screen.findByRole("heading", { name: "New Minecraft version available" });
  }

  it("is offered before anything happens to the server", async () => {
    await hardRestartWithUpdateAvailable();

    expect(dialog().textContent).toContain("1.21.5");
    expect(dialog().textContent).toContain("1.21.4");
    // The panel has not started anything: the status goes back to "running".
    expect(answered).toHaveBeenCalledWith(false);
    expect(sent).toEqual([{ action: "recreate", body: {} }]);
  });

  it("updates when asked to", async () => {
    await hardRestartWithUpdateAvailable();

    choose("Update");

    await waitFor(() =>
      expect(sent[1]).toEqual({ action: "recreate", body: { versionAction: "update" } }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("rebuilds on the version the server already runs when asked to keep it", async () => {
    await hardRestartWithUpdateAvailable();

    choose("Keep current version");

    await waitFor(() =>
      expect(sent[1]).toEqual({ action: "recreate", body: { versionAction: "keep" } }),
    );
  });

  it("does nothing further when cancelled", async () => {
    await hardRestartWithUpdateAvailable();

    choose("Cancel");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent).toHaveLength(1);
  });
});

describe("a newer Minecraft version on a start", () => {
  it("is answered to the start, not to a restart", async () => {
    updateAvailable("start");
    renderTab("stopped");

    fireEvent.click(mainButton("Start"));
    await screen.findByRole("heading", { name: "New Minecraft version available" });
    choose("Update");

    await waitFor(() =>
      expect(sent[1]).toEqual({ action: "start", body: { versionAction: "update" } }),
    );
  });

  it("is asked in words, not in translation keys", async () => {
    // The texts of this prompt were missing: it showed "servers.overview.updateTitle".
    updateAvailable("start");
    renderTab("stopped");

    fireEvent.click(mainButton("Start"));
    await screen.findByRole("dialog");

    expect(dialog().textContent).not.toContain("servers.overview.");
  });
});

describe("settings that wait for a restart", () => {
  const WAITING = "Settings were changed. They apply with the next restart.";

  it("are pointed out, with a way to restart right there", () => {
    renderTab("running", true);

    expect(screen.getByText(WAITING)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));

    expect(within(dialog()).getByRole("heading", { name: "Restart server" })).toBeTruthy();
    expect(sent).toEqual([]);
  });

  it("are applied by a normal restart too, and the dialog says so", () => {
    renderTab("running", true);
    fireEvent.click(mainButton("Restart"));

    const normal = within(dialog()).getByRole("button", { name: "Restart" });

    // Not "a new container": a changed property or mod file needs none.
    expect(normal.textContent).toMatch(/with the changed settings/);
    expect(normal.textContent).not.toMatch(/same container/);
  });

  it("are not mentioned when nothing waits", () => {
    renderTab("running", false);

    expect(screen.queryByText(WAITING)).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
  });
});

describe("a container made with env keys the panel no longer allows", () => {
  const OUTDATED = /environment variables the panel no longer allows; through them, code could run as root/;

  function renderOutdated(status: "running" | "stopped", restartPending = false) {
    return render(
      <OverviewTab
        server={SERVER}
        projectKey="proj"
        live={{ status, envOutdated: true, restartPending, begin, refresh }}
        canUseConsole
      />,
    );
  }

  it("is pointed out while it runs, with a restart that builds it anew", () => {
    renderOutdated("running");

    // Said politely, as the banner of waiting settings is: it stays up as long as the container does.
    expect(screen.getByText(OUTDATED).closest("[role]")?.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));

    const normal = within(dialog()).getByRole("button", { name: "Restart" });
    expect(normal.textContent).toMatch(/builds its container anew/);
    expect(normal.textContent).not.toMatch(/same container/);
    expect(sent).toEqual([]);
  });

  it("is pointed out for a stopped server too, without a restart to offer", () => {
    renderOutdated("stopped");

    expect(screen.getByText(OUTDATED)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
  });

  it("offers one restart, not two, when settings wait as well", () => {
    renderOutdated("running", true);

    expect(screen.getByText(OUTDATED)).toBeTruthy();
    expect(screen.getByText("Settings were changed. They apply with the next restart.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Restart now" })).toHaveLength(1);
  });

  it("is not mentioned otherwise, not even when settings wait", () => {
    renderTab("running", true);

    expect(screen.queryByText(OUTDATED)).toBeNull();
  });
});

describe("a container made before its host hardened", () => {
  const PENDING = /made before server hardening was turned on for its host/;

  function renderPending(status: "running" | "stopped", more: Record<string, boolean> = {}) {
    return render(
      <OverviewTab
        server={SERVER}
        projectKey="proj"
        live={{ status, hardeningPending: true, begin, refresh, ...more }}
        canUseConsole
      />,
    );
  }

  it("is pointed out while it runs, with a restart that makes it anew, hardened", () => {
    renderPending("running");
    const notice = screen.getByText(PENDING);
    expect(notice.closest("[role]")?.getAttribute("role")).toBe("status");
    expect(notice.textContent).toMatch(/a start or restart from the panel makes it anew, hardened/i);
    expect(notice.textContent).toMatch(/Docker's own restarts/);
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    expect(within(dialog()).getByRole("button", { name: "Restart" }).textContent).toMatch(/builds its container anew/);
  });

  it("offers one restart, not two, when settings wait or env keys are outdated as well", () => {
    renderPending("running", { restartPending: true, envOutdated: true });
    expect(screen.getByText(PENDING)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Restart now" })).toHaveLength(1);
  });

  it("offers no restart that would be refused: autopause on a host that hardens", () => {
    renderPending("running", { autopauseRefused: true });
    expect(screen.getByText(PENDING)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
  });

  it("is not mentioned otherwise", () => {
    renderTab("running");
    expect(screen.queryByText(PENDING)).toBeNull();
  });
});

describe("a server with autopause on a host that hardens", () => {
  const REASON = /server hardening is on for its host, and the image's autopause \(ENABLE_AUTOPAUSE\) does not work with it/i;
  const FIX = /Remove ENABLE_AUTOPAUSE from its environment variables/;

  it("is pointed out on its page, saying why it does not start and the fix", () => {
    render(
      <OverviewTab
        server={SERVER}
        projectKey="proj"
        live={{ status: "stopped", autopauseRefused: true, begin, refresh }}
        canUseConsole
      />,
    );
    const notice = screen.getByText(REASON);
    expect(notice.textContent).toMatch(FIX);
    expect(notice.closest("[role]")?.getAttribute("role")).toBe("alert");
  });

  it("is not mentioned otherwise", () => {
    renderTab("stopped");
    expect(screen.queryByText(REASON)).toBeNull();
  });

  it.each(["running", "starting"] as const)(
    "says of a server that is %s that it does not start again until the key is removed, not that it does not start",
    (status) => {
      render(
        <OverviewTab
          server={SERVER}
          projectKey="proj"
          live={{ status, autopauseRefused: true, begin, refresh }}
          canUseConsole
        />,
      );
      expect(screen.queryByText(/This server does not start/)).toBeNull();
      const notice = screen.getByText(/does not start again until/);
      expect(notice.textContent).toMatch(REASON);
      expect(notice.textContent).toMatch(/remove ENABLE_AUTOPAUSE from its environment variables/i);
    },
  );

  describe("offers no start or restart, which the panel would refuse", () => {
    function renderRefused(status: "running" | "stopped", more: Record<string, boolean> = {}) {
      return render(
        <OverviewTab
          server={SERVER}
          projectKey="proj"
          live={{ status, autopauseRefused: true, begin, refresh, ...more }}
          canUseConsole
        />,
      );
    }

    it("holds Start back for a stopped server, so pressing it shows no start and sends nothing", () => {
      renderRefused("stopped");
      const start = mainButton("Start") as HTMLButtonElement;
      expect(start.disabled).toBe(true);
      fireEvent.click(start);
      expect(begin).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    });

    it("holds Restart and its menu back for a running server, and leaves Stop", () => {
      renderRefused("running");
      expect((mainButton("Restart") as HTMLButtonElement).disabled).toBe(true);
      expect((mainButton("More ways to restart") as HTMLButtonElement).disabled).toBe(true);
      expect((mainButton("Stop") as HTMLButtonElement).disabled).toBe(false);
    });

    it.each([
      ["settings wait", { restartPending: true }],
      ["its env keys are outdated", { envOutdated: true }],
      ["its container was made before hardening and settings wait", { hardeningPending: true, restartPending: true }],
      ["all of them", { hardeningPending: true, restartPending: true, envOutdated: true }],
    ])("offers no restart in a banner when %s", (_when, more) => {
      renderRefused("running", more);
      expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
    });
  });

  it("has its refused start said in the user's words, not the panel's", async () => {
    answer = () =>
      Response.json(
        { error: "the panel's own words", code: "AUTOPAUSE_HARDENED", keys: ["ENABLE_AUTOPAUSE"] },
        { status: 409 },
      );
    renderTab("stopped");
    fireEvent.click(mainButton("Start"));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const said = String(toast.error.mock.calls[0][0]);
    expect(said).toMatch(REASON);
    expect(said).toMatch(FIX);
    expect(answered).toHaveBeenCalledWith(false);
  });

  it("has the refusal a node stored as the server's error said in the user's words", async () => {
    const { AUTOPAUSE_HARDENED_TEXT } = await import("@/host/rules/hardening");
    render(
      <OverviewTab
        server={SERVER}
        projectKey="proj"
        live={{ status: "error", containerStatus: AUTOPAUSE_HARDENED_TEXT, begin, refresh }}
        canUseConsole
      />,
    );
    expect(screen.getAllByText(REASON).length).toBeGreaterThan(0);
    expect(screen.queryByText(AUTOPAUSE_HARDENED_TEXT)).toBeNull();
  });
});

describe("a server whose port another server reserves", () => {
  const RESERVED = /another server on its host reserves its port \(25565\)/i;
  const FIX = /Give one of the two another port/;
  const renderTaken = (status: "running" | "stopped", more: Record<string, unknown> = {}) =>
    render(
      <OverviewTab
        server={SERVER}
        projectKey="proj"
        live={{ status, portsTaken: [25565], begin, refresh, ...more }}
        canUseConsole
      />,
    );

  it("is pointed out on its page with the port and the fix, and Start is held back", () => {
    renderTaken("stopped");
    const notice = screen.getByText(RESERVED);
    expect(notice.textContent).toMatch(/does not start/);
    expect(notice.textContent).toMatch(FIX);
    expect(notice.closest("[role]")?.getAttribute("role")).toBe("alert");
    const start = mainButton("Start") as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    expect(begin).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("is said to run on when it runs, with no restart that would be refused, and Stop left", () => {
    renderTaken("running", { restartPending: true });
    expect(screen.getByText(RESERVED).textContent).toMatch(/runs, but .*does not start again/);
    expect((mainButton("Restart") as HTMLButtonElement).disabled).toBe(true);
    expect((mainButton("More ways to restart") as HTMLButtonElement).disabled).toBe(true);
    expect((mainButton("Stop") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
  });

  it("names each of its ports that are another's", () => {
    renderTaken("stopped", { portsTaken: [25565, 25575] });
    expect(screen.getByText(/reserves its port \(25565, 25575\)/)).toBeTruthy();
  });

  it("is not mentioned otherwise", () => {
    renderTab("stopped");
    expect(screen.queryByText(FIX)).toBeNull();
    expect((mainButton("Start") as HTMLButtonElement).disabled).toBe(false);
  });

  it("has a start refused before the page knew of it said in the user's words", async () => {
    answer = () => Response.json({ error: "the panel's own words", code: "PORT_RESERVED" }, { status: 409 });
    renderTab("stopped");
    fireEvent.click(mainButton("Start"));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const said = String(toast.error.mock.calls[0][0]);
    expect(said).toMatch(/another server on its host reserves a port of it/i);
    expect(said).toMatch(FIX);
    expect(answered).toHaveBeenCalledWith(false);
  });

  it("has one that found no free RCON port said with what can be done: no page changes that port", async () => {
    const WAY_OUT = /Delete a server or module .* no longer needed/i;
    answer = () => Response.json({ error: "the panel's own words", code: "RCON_PORT_NONE_FREE" }, { status: 409 });
    renderTab("stopped");
    fireEvent.click(mainButton("Start"));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(String(toast.error.mock.calls[0][0])).toMatch(WAY_OUT);
    cleanup();
    // The same where the start failed after it was claimed.
    render(
      <OverviewTab
        server={SERVER}
        projectKey="proj"
        live={{ status: "error", containerStatus: "No free RCON port", begin, refresh }}
        canUseConsole
      />,
    );
    expect(screen.getByText(WAY_OUT)).toBeTruthy();
  });
});

/** Opens the menu behind the arrow next to Restart. */
const openRestartMenu = () =>
  fireEvent.keyDown(mainButton("More ways to restart"), { key: "Enter" });

describe("planning a restart for later", () => {
  const field = (label: string) => within(dialog()).getByLabelText(label);
  const plan = () => fireEvent.click(within(dialog()).getByRole("button", { name: "Plan restart" }));

  async function openPlanner({ canUseConsole = true } = {}) {
    renderTab("running", false, undefined, canUseConsole);
    openRestartMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Plan a restart…" }));
    await screen.findByRole("heading", { name: "Plan a restart" });
  }

  it("is offered behind the arrow next to Restart", async () => {
    renderTab();

    openRestartMenu();

    expect(await screen.findByRole("menuitem", { name: "Plan a restart…" })).toBeTruthy();
    // Nothing is planned, so there is nothing to cancel.
    expect(screen.queryByRole("menuitem", { name: "Cancel the planned restart" })).toBeNull();
    expect(sent).toEqual([]);
  });

  it("cannot be asked for while the server is not running", () => {
    renderTab("stopped");

    expect((mainButton("More ways to restart") as HTMLButtonElement).disabled).toBe(true);
  });

  it("plans a normal, announced restart in ten minutes unless told otherwise", async () => {
    await openPlanner();
    expect(sent).toEqual([]);

    plan();

    await waitFor(() =>
      expect(sent).toEqual([
        {
          action: "scheduled-restart",
          body: { inMinutes: 10, hard: false, announce: true, locale: "en" },
        },
      ]),
    );
    // Nothing happens to the server now: its status is left alone.
    expect(begin).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Restart planned for /));
    expect(refresh).toHaveBeenCalled();
  });

  it("sends what was chosen: when, which kind, and what to tell the players", async () => {
    await openPlanner();

    fireEvent.change(field("When"), { target: { value: "60" } });
    fireEvent.click(within(dialog()).getByRole("radio", { name: "Hard restart" }));
    fireEvent.change(field("Message for the players (optional)"), {
      target: { value: "Installing an update" },
    });
    plan();

    await waitFor(() =>
      expect(sent[0]?.body).toEqual({
        inMinutes: 60,
        hard: true,
        announce: true,
        message: "Installing an update",
        locale: "en",
      }),
    );
  });

  it("asks for no message from someone who may not use the server's console", async () => {
    // Text of one's own in the game's chat is what the console is for: the
    // panel would refuse it. The fixed announcement is still theirs to make.
    await openPlanner({ canUseConsole: false });

    expect(within(dialog()).getByRole("switch", { name: "Announce in the game" })).toBeTruthy();
    expect(within(dialog()).queryByLabelText("Message for the players (optional)")).toBeNull();

    plan();
    await waitFor(() =>
      expect(sent[0]?.body).toEqual({ inMinutes: 10, hard: false, announce: true, locale: "en" }),
    );
  });

  it("says that a planned hard restart keeps the Minecraft version", async () => {
    await openPlanner();

    fireEvent.click(within(dialog()).getByRole("radio", { name: "Hard restart" }));

    // Nobody is there to answer the question about a newer version.
    expect(dialog().textContent).toMatch(/Minecraft version stays/);
  });

  it("can be planned without telling the players", async () => {
    await openPlanner();

    fireEvent.click(within(dialog()).getByRole("switch", { name: "Announce in the game" }));

    expect(within(dialog()).queryByLabelText("Message for the players (optional)")).toBeNull();
    plan();
    await waitFor(() =>
      expect(sent[0]?.body).toEqual({ inMinutes: 10, hard: false, announce: false, locale: "en" }),
    );
  });

  it("takes a set time in place of a delay", async () => {
    await openPlanner();
    const local = "2099-01-01T03:00";

    fireEvent.change(field("When"), { target: { value: "at" } });
    fireEvent.change(field("Date and time"), { target: { value: local } });
    plan();

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toEqual({
      at: new Date(local).toISOString(),
      hard: false,
      announce: true,
      locale: "en",
    });
  });

  it("does not send a set time that has passed, and says what is wrong", async () => {
    await openPlanner();

    fireEvent.change(field("When"), { target: { value: "at" } });
    fireEvent.change(field("Date and time"), { target: { value: "2020-01-01T03:00" } });
    plan();

    expect(await within(dialog()).findByText("Choose a time that lies ahead.")).toBeTruthy();
    expect(sent).toEqual([]);
  });

  it("says why the panel refused the plan, and stays open to change it", async () => {
    answer = () =>
      Response.json({ error: "A restart can be planned at most 7 days ahead" }, { status: 400 });
    await openPlanner();

    plan();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("A restart can be planned at most 7 days ahead"),
    );
    expect(within(dialog()).getByRole("heading", { name: "Plan a restart" })).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("a restart that is planned", () => {
  const inHalfAnHour = (): Plan => ({
    at: new Date(Date.now() + 30 * 60_000).toISOString(),
    hard: false,
    announce: true,
    message: "Installing an update",
  });
  const cancelled = { action: "scheduled-restart", body: undefined, method: "DELETE" };

  it("is shown with its time, how long that is, and what the players are told", () => {
    renderTab("running", false, inHalfAnHour());

    const notice = screen.getByText(/^Restart planned for /).closest("[role=status]") as HTMLElement;

    expect(notice.textContent).toMatch(/in 30 min/);
    expect(notice.textContent).toMatch(/Players are told in the game\./);
    expect(notice.textContent).toMatch(/Installing an update/);
  });

  it("is called a hard restart when it is one", () => {
    renderTab("running", false, { ...inHalfAnHour(), hard: true });

    expect(screen.getByText(/^Hard restart planned for /)).toBeTruthy();
  });

  it("does not claim that players are told when they are not", () => {
    renderTab("running", false, { ...inHalfAnHour(), announce: false, message: undefined });

    expect(screen.getByText(/^Restart planned for /)).toBeTruthy();
    expect(screen.queryByText(/Players are told/)).toBeNull();
  });

  it("can be cancelled right there", async () => {
    answer = () => new Response(null, { status: 204 });
    renderTab("running", false, inHalfAnHour());

    fireEvent.click(screen.getByRole("button", { name: "Cancel restart" }));

    await waitFor(() => expect(sent).toEqual([cancelled]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Planned restart cancelled"));
    expect(refresh).toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it("can be cancelled from the menu next to Restart too", async () => {
    answer = () => new Response(null, { status: 204 });
    renderTab("running", false, inHalfAnHour());

    openRestartMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Cancel the planned restart" }));

    await waitFor(() => expect(sent).toEqual([cancelled]));
  });

  it("says so when the panel could not cancel it", async () => {
    answer = () => Response.json({ error: "Server not found" }, { status: 404 });
    renderTab("running", false, inHalfAnHour());

    fireEvent.click(screen.getByRole("button", { name: "Cancel restart" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Server not found"));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("is not mentioned when nothing is planned", () => {
    renderTab();

    expect(screen.queryByText(/planned for/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel restart" })).toBeNull();
  });
});

/** What the notification of an accepted action said, and which mob it came with. */
async function notification(): Promise<{ text: string; mob: string | null }> {
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  const [text, options] = toast.success.mock.calls[0] as [string, { icon?: ReactNode }?];
  if (!options?.icon) return { text, mob: null };

  const { container } = render(<>{options.icon}</>);
  return { text, mob: container.querySelector("[data-mob]")?.getAttribute("data-mob") ?? null };
}

describe("the notification of an accepted action", () => {
  it("pops the mob on a hard stop: the container is blown away", async () => {
    renderTab();
    fireEvent.click(mainButton("Stop"));

    choose("Hard stop");

    expect(await notification()).toEqual({
      text: "Server stopping, container is being removed",
      mob: "popper",
    });
  });

  it("pops the mob on a hard restart", async () => {
    renderTab();
    fireEvent.click(mainButton("Restart"));

    choose("Hard restart");

    expect(await notification()).toEqual({
      text: "Server restarting, container is being rebuilt",
      mob: "popper",
    });
  });

  it("stays plain on a normal stop: the container is kept", async () => {
    renderTab();
    fireEvent.click(mainButton("Stop"));

    choose("Stop");

    expect(await notification()).toEqual({ text: "Server stopping", mob: null });
  });

  it("stays plain on a normal restart", async () => {
    renderTab();
    fireEvent.click(mainButton("Restart"));

    choose("Restart");

    expect(await notification()).toEqual({ text: "Server restarting", mob: null });
  });

  it("stays plain on a start: the sheep comes once the server is really up", async () => {
    renderTab("stopped");

    fireEvent.click(mainButton("Start"));

    expect(await notification()).toEqual({ text: "Server starting", mob: null });
  });
});
