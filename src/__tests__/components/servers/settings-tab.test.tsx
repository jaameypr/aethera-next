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
