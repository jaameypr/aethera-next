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

/** What was sent to the panel, in order. */
let sent: { action: string; body: unknown }[] = [];
/** What the panel answers; replaced per test. */
let answer: (action: string, body: unknown) => Response;

/** What the page's status hook was told. */
const answered = vi.fn();
const begin = vi.fn((_transitional: "starting" | "stopping") => answered);

function renderTab(status: "running" | "stopped" = "running") {
  return render(<OverviewTab server={SERVER} projectKey="proj" live={{ status, begin }} />);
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
      sent.push({ action, body });
      return answer(action, body);
    }),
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

    const names = screen.getAllByRole("button").map((b) => b.textContent?.trim());

    expect(names).toEqual(["Start", "Stop", "Restart"]);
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
