// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { MoveView } from "@/lib/moves/types";

// Moving a server: "Move to…" in its settings, and the move's state at the
// top of its page (progress, failure, what was left behind and what can be
// done with it).

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const actions = vi.hoisted(() => ({ checkRouteNameAction: vi.fn(async () => true) }));
vi.mock("@/app/(app)/actions/servers", () => actions);

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { ServerMoveProvider } from "@/components/servers/move/server-move-context";
import { MoveStatus } from "@/components/servers/move/move-status";
import { MoveServerCard } from "@/components/servers/move/move-server-card";
import { SettingsTab } from "@/components/servers/tabs/SettingsTab";

const GB = 2 ** 30;
const BERLIN = "65f0000000000000000000a1";
const HAMBURG = "65f0000000000000000000b2";
const CAP = { memory: { total: 16 * GB, free: 8 * GB }, cores: 4, disk: { data: { total: 100 * GB, free: 40 * GB }, backup: null } };
const HOSTS = [
  { id: "local", name: null, online: true, address: null, capacity: CAP, capacityAt: null },
  { id: BERLIN, name: "berlin", online: true, address: "berlin.example.com", capacity: CAP, capacityAt: null },
  { id: HAMBURG, name: "hamburg", online: false, address: null, capacity: null, capacityAt: null },
];

const LOCAL = { id: "local", name: null, online: true };
const ON_BERLIN = { id: BERLIN, name: "berlin", online: true };

function view(over: Partial<MoveView>): MoveView {
  return {
    id: "m1",
    state: "moving",
    step: "copying",
    from: LOCAL,
    to: ON_BERLIN,
    wasRunning: true,
    startedAt: "2026-12-06T10:00:00.000Z",
    finishedAt: null,
    error: null,
    errorCode: null,
    errorParams: null,
    notRestarted: false,
    notRestartedCode: null,
    backByName: false,
    givingUp: false,
    waitingFor: null,
    logLines: [],
    left: null,
    pending: [],
    canConfirm: false,
    canRevert: false,
    canGiveUp: false,
    canMarkAgain: false,
    givenUp: null,
    copy: null,
    canGiveUpWait: false,
    giveUpWaitHosts: [],
    waitGivenUp: [],
    targetBackups: null,
    runId: null,
    address: { before: null, after: null },
    target: { routing: "off", nameTaken: false },
    ...over,
  };
}

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let sent: { key: string; body: unknown }[];

beforeEach(() => {
  sent = [];
  routes = {
    "GET /api/servers/s1/move": () => ({ status: 200, body: { move: null } }),
    "GET /api/projects/proj/hosts": () => ({ status: 200, body: HOSTS }),
  };
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${String(input)}`;
      sent.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const route = routes[key];
      const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
      return { ok: status < 300, status, json: async () => body } as Response;
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const posts = () => sent.filter((s) => s.key.startsWith("POST"));

function renderCard(currentHost = "local", disabled = false, routeName: string | null = null) {
  return render(
    <ServerMoveProvider serverId="s1" pollMs={20}>
      <MoveStatus />
      <MoveServerCard
        serverId="s1"
        serverName="Survival"
        serverPort={25565}
        projectKey="proj"
        currentHost={currentHost}
        disabled={disabled}
        routeName={routeName}
      />
    </ServerMoveProvider>,
  );
}

describe("Move to…", () => {
  it("offers the hosts open to the project except the one the server is on, an offline one only shown", async () => {
    renderCard("local");
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    const [berlin, hamburg] = screen.getAllByTestId("target-host") as HTMLButtonElement[];
    expect(within(berlin).getByText("berlin")).toBeTruthy();
    expect(berlin.disabled).toBe(false);
    expect(within(hamburg).getByText("hamburg")).toBeTruthy();
    expect(hamburg.disabled).toBe(true);
    expect(screen.queryByText("This machine")).toBeNull();
  });

  it("names the panel's machine as elsewhere when the server is on a node", async () => {
    renderCard(BERLIN);
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    expect(within(screen.getAllByTestId("target-host")[0]).getByText("This machine")).toBeTruthy();
  });

  it("says what happens to a running server and to the copy left behind", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    expect(screen.getByText(/stopped, copied with its backups, checked, and started again on the new host/)).toBeTruthy();
    expect(screen.getByText(/The copy on the old host stays until you confirm the move\./)).toBeTruthy();
  });

  it("moves after a confirmation, without a chat warning unless one is asked for", async () => {
    routes["POST /api/servers/s1/move"] = () => ({ status: 202, body: { move: view({}) } });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    expect((screen.getByRole("checkbox", { name: /Warn the players/ }) as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");

    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    expect(posts()).toEqual([]);

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Move Survival to berlin?")).toBeTruthy();
    expect(within(dialog).getByText("From This machine to berlin.")).toBeTruthy();
    expect(within(dialog).getByText("There is no warning in the chat before the stop.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Move server" }));

    await waitFor(() => expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN } }]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Survival moves to berlin"));
    expect(router.refresh).toHaveBeenCalled();
  });

  it("sends the chat warning's seconds, 30 unless changed", async () => {
    routes["POST /api/servers/s1/move"] = () => ({ status: 202, body: { move: view({}) } });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("checkbox", { name: /Warn the players/ }));
    expect((screen.getByLabelText("Seconds before the stop") as HTMLInputElement).value).toBe("30");
    fireEvent.change(screen.getByLabelText("Seconds before the stop"), { target: { value: "60" } });

    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    expect(screen.getByText("The players are warned in the chat 60 seconds before the stop.")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN, warnSeconds: 60 } }]),
    );
  });

  it("keeps the server's own port on the target unless another is entered, and sends only another", async () => {
    routes["POST /api/servers/s1/move"] = () => ({ status: 202, body: { move: view({}) } });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    const port = screen.getByLabelText("Port on the target") as HTMLInputElement;
    expect(port.value).toBe("25565");

    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.change(port, { target: { value: "25570" } });
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    expect(screen.getByText("On berlin the server gets port 25570: players connect to that port.")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN, port: 25570 } }]),
    );
  });

  it("does not send the port when it is the server's own", async () => {
    routes["POST /api/servers/s1/move"] = () => ({ status: 202, body: { move: view({}) } });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.change(screen.getByLabelText("Port on the target"), { target: { value: "25570" } });
    fireEvent.change(screen.getByLabelText("Port on the target"), { target: { value: "25565" } });
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    expect(screen.queryByText(/the server gets port/)).toBeNull();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() => expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN } }]));
  });

  it("does not move to a port outside 1 to 65535", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    const button = () => screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement;
    for (const value of ["0", "65536", "", "25565.5"]) {
      fireEvent.change(screen.getByLabelText("Port on the target"), { target: { value } });
      expect(button().disabled).toBe(true);
    }
    fireEvent.change(screen.getByLabelText("Port on the target"), { target: { value: "65535" } });
    expect(button().disabled).toBe(false);
  });

  it("when the port is taken on the target, says so at the port field and puts the cursor there", async () => {
    let answer = {
      status: 409,
      body: { error: "Port 25565 is already used by another server", code: "PORT_IN_USE" } as unknown,
    };
    routes["POST /api/servers/s1/move"] = () => answer;
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));

    const port = screen.getByLabelText("Port on the target") as HTMLInputElement;
    await waitFor(() => expect(screen.getByText("Port 25565 is already used by another server")).toBeTruthy());
    expect(toast.error).toHaveBeenCalledWith("The server's port is taken on the host it would go to.", {
      description: "Port 25565 is already used by another server",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(port));
    expect(port.getAttribute("aria-invalid")).toBe("true");

    // Another port: the message goes, and the move is asked for with it.
    fireEvent.change(port, { target: { value: "25570" } });
    expect(screen.queryByText("Port 25565 is already used by another server")).toBeNull();
    answer = { status: 202, body: { move: view({ port: 25570 }) } };
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(posts().map((p) => p.body)).toEqual([{ to: BERLIN }, { to: BERLIN, port: 25570 }]),
    );
  });

  it("does not move with a warning outside 10 to 300 seconds", async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("checkbox", { name: /Warn the players/ }));
    fireEvent.change(screen.getByLabelText("Seconds before the stop"), { target: { value: "5" } });
    expect((screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Seconds before the stop"), { target: { value: "301" } });
    expect((screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Seconds before the stop"), { target: { value: "300" } });
    expect((screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says in the user's words why the panel refused, with the panel's message", async () => {
    routes["POST /api/servers/s1/move"] = () => ({
      status: 409,
      body: { error: "Port 25565 is in use on berlin", code: "PORT_IN_USE" },
    });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The server's port is taken on the host it would go to.", {
        description: "Port 25565 is in use on berlin",
      }),
    );
  });

  it("shows the panel's message for a refusal it has no words of its own for", async () => {
    routes["POST /api/servers/s1/move"] = () => ({ status: 400, body: { error: "Something odd" } });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Something odd"));
  });

  it("cannot move a server whose node cannot be reached", async () => {
    renderCard(BERLIN, true);
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    expect((screen.getAllByTestId("target-host")[0] as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Move to…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("cannot start a move while one goes on", async () => {
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move: view({ state: "moving" }) } });
    renderCard();
    await waitFor(() => expect(screen.getByText("The server is moving right now.")).toBeTruthy());
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    expect((screen.getAllByTestId("target-host")[0] as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Move to…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("cannot start a move while the copy of the last one waits for its confirmation", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({ state: "moved", step: "done", canConfirm: true, left: { host: LOCAL, bytes: GB, backups: 2 } }),
      },
    });
    renderCard(BERLIN);
    await waitFor(() =>
      expect(screen.getByText("The last move waits for a confirmation at the top of this page.")).toBeTruthy(),
    );
    expect((screen.getByRole("button", { name: "Move to…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("cannot start a move while the target's copy of a failed one waits for its confirmation", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({
          state: "failed",
          step: "returning",
          errorCode: "MOVE_NOT_READY",
          canConfirm: true,
          left: { host: ON_BERLIN, bytes: GB, backups: 0 },
        }),
      },
    });
    renderCard();
    await waitFor(() =>
      expect(screen.getByText("The last move waits for a confirmation at the top of this page.")).toBeTruthy(),
    );
    expect((screen.getByRole("button", { name: "Move to…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("is in the settings only for who may move the server", async () => {
    const server = { _id: "s1", name: "Survival", status: "stopped", port: 25565, memory: 4096, startOnBoot: false };
    const live = { status: "stopped" as const, restartPending: false, refresh: vi.fn() };
    const { unmount } = render(<SettingsTab server={server} projectKey="proj" live={live} />);
    expect(screen.queryByTestId("move-server-card")).toBeNull();
    unmount();

    render(<SettingsTab server={server} projectKey="proj" live={live} canMove />);
    expect(screen.getByTestId("move-server-card")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
  });

  it("is not offered for a server whose node was revoked", () => {
    const server = { _id: "s1", name: "Survival", status: "stopped", port: 25565, memory: 4096, startOnBoot: false };
    const live = { status: "stopped" as const, restartPending: false, refresh: vi.fn() };
    render(<SettingsTab server={server} projectKey="proj" live={live} canMove hostRemoved />);
    expect(screen.queryByTestId("move-server-card")).toBeNull();
  });
});

function renderStatus() {
  return render(
    <ServerMoveProvider serverId="s1" pollMs={20}>
      <MoveStatus />
    </ServerMoveProvider>,
  );
}

const previewKey = (to: string, extra: Record<string, string> = {}) =>
  `GET /api/servers/s1/move?${new URLSearchParams({ to, ...extra })}`;

describe("a routed server's move", () => {
  it("says the address after the move before 'Move'", async () => {
    routes[previewKey(BERLIN)] = () => ({
      status: 200,
      body: {
        move: null,
        preview: {
          address: { before: "survival.local.test", after: "survival.berlin.test" },
          target: { routing: "on", nameTaken: false },
        },
      },
    });
    renderCard("local", false, "survival");
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    await waitFor(() =>
      expect(
        screen.getByText("After the move, players connect to survival.berlin.test. survival.local.test stops working."),
      ).toBeTruthy(),
    );
    // The name stays: no port and no other name asked for.
    expect(screen.queryByLabelText("Port on the target")).toBeNull();
    expect(screen.queryByLabelText("Name in the address")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() => expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN } }]));
  });

  it("asks for a port on a target without a players' domain", async () => {
    routes[previewKey(BERLIN)] = () => ({
      status: 200,
      body: { move: null, preview: { address: { before: "survival.local.test", after: null }, target: { routing: "off", nameTaken: false } } },
    });
    routes[previewKey(BERLIN, { port: "25570" })] = () => ({
      status: 200,
      body: {
        move: null,
        preview: {
          address: { before: "survival.local.test", after: "berlin.example.com:25570" },
          target: { routing: "off", nameTaken: false },
        },
      },
    });
    routes["POST /api/servers/s1/move"] = () => ({ status: 202, body: { move: view({}) } });
    renderCard("local", false, "survival");
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    await waitFor(() =>
      expect(screen.getByText("berlin has no players' domain. The server gets its own port there:")).toBeTruthy(),
    );
    // No port yet: the server has none of its own to keep.
    const port = screen.getByLabelText("Port on the target") as HTMLInputElement;
    expect(port.value).toBe("");
    const button = () => screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    fireEvent.change(port, { target: { value: "25570" } });
    await waitFor(() =>
      expect(screen.getByText("After the move, players connect to berlin.example.com:25570. survival.local.test stops working.")).toBeTruthy(),
    );
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN, port: 25570 } }]),
    );
  });

  it("asks for another name when it is taken on the target", async () => {
    const preview = (after: string, nameTaken: boolean) => () => ({
      status: 200,
      body: {
        move: null,
        preview: { address: { before: "survival.local.test", after }, target: { routing: "on", nameTaken } },
      },
    });
    routes[previewKey(BERLIN)] = preview("survival.berlin.test", true);
    routes[previewKey(BERLIN, { name: "survival2" })] = preview("survival2.berlin.test", false);
    routes["POST /api/servers/s1/move"] = () => ({ status: 202, body: { move: view({}) } });
    renderCard("local", false, "survival");
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    await waitFor(() => expect(screen.getByText("The name survival is taken on berlin. Choose another:")).toBeTruthy());
    const button = () => screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Name in the address"), { target: { value: "survival2" } });
    await waitFor(() => expect(screen.getByText("survival2.berlin.test", { exact: false })).toBeTruthy());
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move", body: { to: BERLIN, route: { name: "survival2" } } }]),
    );
  });

  it("does not move under a name that the name field's own check finds taken after the preview", async () => {
    const preview = (after: string, nameTaken: boolean) => () => ({
      status: 200,
      body: {
        move: null,
        preview: { address: { before: "survival.local.test", after }, target: { routing: "on", nameTaken } },
      },
    });
    routes[previewKey(BERLIN)] = preview("survival.berlin.test", true);
    routes[previewKey(BERLIN, { name: "survival2" })] = preview("survival2.berlin.test", false);
    let answer: (free: boolean) => void = () => {};
    actions.checkRouteNameAction.mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)));
    try {
      renderCard("local", false, "survival");
      await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
      fireEvent.click(screen.getAllByTestId("target-host")[0]);
      const field = await screen.findByLabelText("Name in the address");
      const button = () => screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement;
      actions.checkRouteNameAction.mockClear();
      fireEvent.change(field, { target: { value: "survival2" } });
      // The preview found the name free; the field's check is still out.
      await waitFor(() => expect(button().disabled).toBe(false));
      await waitFor(() => expect(actions.checkRouteNameAction).toHaveBeenCalledTimes(1));
      answer(false);
      // Nothing else changes on the page: the answer alone must close the button.
      await waitFor(() => expect(button().disabled).toBe(true));
    } finally {
      actions.checkRouteNameAction.mockImplementation(async () => true);
    }
  });

  it("asks for another name when the panel refuses the name as taken meanwhile", async () => {
    let asked = 0;
    routes[previewKey(BERLIN)] = () => ({
      status: 200,
      body: {
        move: null,
        // Free when first asked; another server took it before the move started.
        preview: { address: { before: "survival.local.test", after: "survival.berlin.test" }, target: { routing: "on", nameTaken: ++asked > 1 } },
      },
    });
    routes["POST /api/servers/s1/move"] = () => ({
      status: 409,
      body: { error: "Another server of this host has that name", code: "ROUTE_NAME_TAKEN" },
    });
    renderCard("local", false, "survival");
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    await waitFor(() => expect(screen.getByTestId("move-address")).toBeTruthy());
    expect(screen.queryByLabelText("Name in the address")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));

    await waitFor(() => expect(screen.getByLabelText("Name in the address")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("The name survival is taken on berlin. Choose another:")).toBeTruthy());
    // Asked again: now taken, so nothing moves until another name is typed.
    await waitFor(() => expect(asked).toBe(2));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it("says when it could not check what the move would give, and does not move", async () => {
    routes[previewKey(BERLIN)] = () => ({ status: 500, body: { error: "Internal error" } });
    renderCard("local", false, "survival");
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Could not check what the move would give."));
    expect((screen.getByRole("button", { name: "Move to berlin…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("move-address")).toBeNull();
    expect(posts()).toEqual([]);
  });

  it("says the new move refusals in the user's words", async () => {
    routes["POST /api/servers/s1/move"] = () => ({ status: 400, body: { error: "A port is needed", code: "PORT_NEEDED" } });
    renderCard();
    await waitFor(() => expect(screen.getAllByTestId("target-host")).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId("target-host")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to berlin…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Move server" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This server needs a port of its own on that host.", {
        description: "A port is needed",
      }),
    );
  });
});

describe("the move at the top of the server page", () => {
  it("shows nothing without a move", async () => {
    renderStatus();
    await waitFor(() => expect(sent.map((s) => s.key)).toContain("GET /api/servers/s1/move"));
    expect(screen.queryByTestId("move-status")).toBeNull();
  });

  it("shows the step in words while the server moves, asks again until it is done, then renders the page again", async () => {
    let move = view({ state: "moving", step: "copying" });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    renderStatus();
    await waitFor(() => expect(screen.getByText("Moving from This machine to berlin")).toBeTruthy());
    expect(screen.getByText("Copying the files")).toBeTruthy();

    move = view({ state: "moving", step: "starting" });
    await waitFor(() => expect(screen.getByText("Starting the server on the new host")).toBeTruthy());
    expect(router.refresh).not.toHaveBeenCalled();

    move = view({ state: "moved", step: "done", left: { host: LOCAL, bytes: 3 * GB, backups: 2 } });
    await waitFor(() => expect(screen.getByText("Moved from This machine to berlin.")).toBeTruthy());
    expect(router.refresh).toHaveBeenCalled();

    // Done: no more asking.
    const asked = sent.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(sent.length).toBe(asked);
  });

  it("names the other port the server gets on the target, when one was picked", async () => {
    let move = view({ state: "moving", step: "copying", port: 25570 });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    renderStatus();
    await waitFor(() => expect(screen.getByText("Moving from This machine to berlin, on port 25570")).toBeTruthy());

    move = view({ state: "moved", step: "done", port: 25570, left: { host: LOCAL, bytes: GB, backups: 0 } });
    await waitFor(() => expect(screen.getByText("Moved from This machine to berlin, on port 25570.")).toBeTruthy());
  });

  it("shows why a move failed, the last log lines, and the cleanups that wait for a host", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({
          state: "failed",
          step: "returning",
          error: "The server did not start on hamburg",
          logLines: ["[Server thread/ERROR]: Failed to bind to port", "Stopping server"],
          pending: ["discardStaging", "removeCopies", "restartOnSource"],
          from: ON_BERLIN,
          to: { id: HAMBURG, name: "hamburg", online: false },
        }),
      },
    });
    renderStatus();
    await waitFor(() => expect(screen.getByText("Moving from berlin to hamburg failed")).toBeTruthy());
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("The server did not start on hamburg")).toBeTruthy();
    expect(screen.getByText("Last log lines (2)")).toBeTruthy();
    expect(screen.getByText(/Failed to bind to port/)).toBeTruthy();
    expect(screen.getByText("Cleanup waits for hamburg to be reachable.")).toBeTruthy();
    expect(screen.getByText("Cleanup waits for berlin to be reachable.")).toBeTruthy();
    expect(screen.getByText("The server starts again on berlin as soon as it can be reached.")).toBeTruthy();
  });

  it("shows what was left on the old host, and deletes it only after a confirmation", async () => {
    let move = view({
      state: "moved",
      step: "done",
      left: { host: LOCAL, bytes: 3 * GB, backups: 2 },
      canConfirm: true,
      canRevert: true,
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/confirm"] = () => {
      move = view({ state: "confirmed", step: "done", finishedAt: "2026-12-06T11:00:00.000Z" });
      return { status: 200, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByText("Left on This machine: 3 GB (2 backups)")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("The copy on This machine is deleted for good.")).toBeTruthy();
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete the copy" }));

    await waitFor(() => expect(posts().map((p) => p.key)).toEqual(["POST /api/servers/s1/move/confirm"]));
    await waitFor(() => expect(screen.queryByTestId("move-status")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Move confirmed: the copy on This machine is deleted");
    expect(router.refresh).toHaveBeenCalled();
  });

  it("goes back to the state before the move only once the user ticked that they understood", async () => {
    let move = view({
      state: "moved",
      step: "done",
      left: { host: LOCAL, bytes: null, backups: 1 },
      canConfirm: true,
      canRevert: true,
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/revert"] = () => {
      move = view({ state: "reverting", step: "revertStopping" });
      return { status: 202, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByText("Left on This machine: size not known yet (1 backup)")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Back to the state before the move" }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(
        "Everything that happened on the server since the move is lost: the server goes back to its copy on This machine. The data it has on berlin is kept until you confirm.",
      ),
    ).toBeTruthy();
    const go = within(dialog).getByRole("button", { name: "Go back" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);

    fireEvent.click(within(dialog).getByRole("checkbox", { name: "I understand" }));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);

    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/revert", body: { understood: true } }]),
    );
    await waitFor(() => expect(screen.getByText("Going back from berlin to This machine")).toBeTruthy());
    expect(screen.getByText("Stopping the server")).toBeTruthy();
  });

  it("when going back is refused as the server's port is taken there, says the ways on, and goes back with another port (#93)", async () => {
    let move = view({
      state: "moved",
      step: "done",
      left: { host: LOCAL, bytes: null, backups: 0 },
      canConfirm: true,
      canRevert: true,
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    let refuse = true;
    routes["POST /api/servers/s1/move/revert"] = () => {
      if (refuse) return { status: 409, body: { error: "Port 25565 is already used by another server", code: "PORT_IN_USE" } };
      move = view({ state: "reverting", step: "revertStopping" });
      return { status: 202, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Back to the state before the move" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Back to the state before the move" }));
    let dialog = screen.getByRole("dialog");
    // Its own port there, unless it is taken: no field before.
    expect(within(dialog).queryByLabelText("Port on This machine")).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "I understand" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Go back" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "The server's port is taken on This machine now. Keep the move by confirming it, or go back with another port.",
        { description: "Port 25565 is already used by another server" },
      ),
    );
    dialog = screen.getByRole("dialog");
    const field = within(dialog).getByLabelText("Port on This machine") as HTMLInputElement;
    const go = within(dialog).getByRole("button", { name: "Go back" }) as HTMLButtonElement;
    fireEvent.change(field, { target: { value: "70000" } });
    expect(go.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "25570" } });
    expect(go.disabled).toBe(false);
    refuse = false;
    fireEvent.click(go);

    await waitFor(() =>
      expect(posts().at(-1)).toEqual({ key: "POST /api/servers/s1/move/revert", body: { understood: true, port: 25570 } }),
    );
    await waitFor(() => expect(screen.getByText("Going back from berlin to This machine")).toBeTruthy());
  });

  it("offers no other port for going back by name, and says the ways on (#93)", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({
          state: "moved",
          step: "done",
          left: { host: LOCAL, bytes: null, backups: 0 },
          canConfirm: true,
          canRevert: true,
          backByName: true,
        }),
      },
    });
    routes["POST /api/servers/s1/move/revert"] = () => ({
      status: 409,
      body: { error: "Port 25575 is already used by another server", code: "PORT_IN_USE" },
    });
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Back to the state before the move" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Back to the state before the move" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "I understand" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Go back" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "A port of the server is taken on This machine now. Keep the move by confirming it, or go back once that port is free there.",
        { description: "Port 25575 is already used by another server" },
      ),
    );
    expect(within(screen.getByRole("dialog")).queryByLabelText("Port on This machine")).toBeNull();
  });

  it("after going back, offers to delete what is left on the new host", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({
          state: "reverted",
          step: "done",
          left: { host: ON_BERLIN, bytes: 512 * 2 ** 20, backups: 0 },
          canConfirm: true,
        }),
      },
    });
    renderStatus();
    await waitFor(() => expect(screen.getByText("Back on This machine.")).toBeTruthy());
    expect(screen.getByText("Left on berlin: 512 MB (0 backups)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm move" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back to the state before the move" })).toBeNull();
  });

  it("offers no action the user may not take", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: { move: view({ state: "moved", step: "done", left: { host: LOCAL, bytes: GB, backups: 0 } }) },
    });
    renderStatus();
    await waitFor(() => expect(screen.getByText("Left on This machine: 1 GB (0 backups)")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Confirm move" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Back to the state before the move" })).toBeNull();
  });
});

/** The status at the top of the page, for one move as the panel gives it. */
async function showMove(move: MoveView, waitFor_: string) {
  routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
  const result = renderStatus();
  await waitFor(() => expect(screen.getByText(waitFor_)).toBeTruthy());
  return result;
}

describe("why a move stopped, and the ways out", () => {
  it("says that a move waits for its turn, and that nothing is stopped until then", async () => {
    await showMove(view({ state: "moving", step: "queued" }), "Moving from This machine to berlin");
    expect(screen.getByText("Waiting for its turn")).toBeTruthy();
    expect(
      screen.getByText("At most two moves run on a node at a time. Nothing is stopped until its turn comes."),
    ).toBeTruthy();
  });

  it("says why a move failed in the user's words, not in the panel's English", async () => {
    await showMove(
      view({
        state: "failed",
        step: "listing",
        errorCode: "NOT_ENOUGH_DISK",
        errorParams: { gib: 12 },
        error: "berlin has 3 GiB free, 12 GiB needed",
      }),
      "Moving from This machine to berlin failed",
    );
    expect(screen.getByText("The target does not have enough free disk: about 12 GiB are needed.")).toBeTruthy();
    expect(screen.queryByText(/3 GiB free/)).toBeNull();
    expect(screen.queryByText(/^Details:/)).toBeNull();
  });

  it("adds the host's own words as details only where the code cannot say what happened", async () => {
    const { unmount } = await showMove(
      view({ state: "failed", step: "copying", errorCode: "MOVE_HOST_ERROR", error: "EACCES: permission denied" }),
      "A host reported an error.",
    );
    expect(screen.getByText("Details: EACCES: permission denied")).toBeTruthy();
    unmount();

    await showMove(
      view({ state: "failed", step: "copying", errorCode: "MOVE_FAILED", error: "Something odd" }),
      "The move failed.",
    );
    expect(screen.getByText("Details: Something odd")).toBeTruthy();
  });

  it("keeps the panel's words for a code the page does not know, and for a value the code needs but lacks", async () => {
    const { unmount } = await showMove(
      view({ state: "failed", step: "copying", errorCode: "SOMETHING_NEW", error: "A new kind of failure" }),
      "A new kind of failure",
    );
    unmount();
    await showMove(
      view({ state: "failed", step: "copying", errorCode: "MOVE_UNCOPYABLE", error: "2 entries cannot be copied" }),
      "2 entries cannot be copied",
    );
  });

  it("says when the server could not be started again on the host it came from", async () => {
    await showMove(
      view({ state: "failed", step: "returning", errorCode: "MOVE_START_FAILED", notRestarted: true }),
      "The server could not be started on the target.",
    );
    expect(screen.getByText("The server could not be started again on This machine.")).toBeTruthy();
  });

  it("says what to do when the server was not started again because the router there has its port 25565 now (#93)", async () => {
    await showMove(
      view({
        state: "failed",
        step: "returning",
        errorCode: "MOVE_NOT_READY",
        notRestarted: true,
        notRestartedCode: "ROUTER_PORT",
      }),
      "The server did not report running on the target in time.",
    );
    expect(
      screen.getByText(
        "The server was not started again on This machine: port 25565 is its router's there now, which reaches servers by name. Give the server another port, or switch it to a name, then start it.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("The server could not be started again on This machine.")).toBeNull();
  });

  it("says to give the server another port when it went back without one another server reserved (M4)", async () => {
    await showMove(
      view({
        state: "failed",
        step: "returning",
        errorCode: "TARGET_REVOKED",
        notRestarted: true,
        notRestartedCode: "PORT_TAKEN",
      }),
      "The target node was revoked, so the server went back to the host it came from.",
    );
    const text =
      "The server was not started on This machine: another server reserved one of its ports there meanwhile. Give the server another port in its settings, then start it.";
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText("The server could not be started again on This machine.")).toBeNull();
  });

  it("says it after a going back too, which was not started for a port another server reserved (M4)", async () => {
    await showMove(
      view({
        state: "reverted",
        step: "done",
        errorCode: "REVERT_NOT_STARTED",
        error: "Back on the source, but not started there: a port of it is another server's there now",
        notRestarted: true,
        notRestartedCode: "PORT_TAKEN",
      }),
      "The server is back on the host it came from, but could not be started there.",
    );
    expect(
      screen.getByText(
        "The server was not started on This machine: another server reserved one of its ports there meanwhile. Give the server another port in its settings, then start it.",
      ),
    ).toBeTruthy();
  });

  it("after a failure past the placement, offers to delete the target's newer data, saying so", async () => {
    let move = view({
      state: "failed",
      step: "returning",
      errorCode: "MOVE_NOT_READY",
      left: { host: ON_BERLIN, bytes: GB, backups: 0 },
      canConfirm: true,
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/confirm"] = () => {
      move = view({ state: "confirmed", step: "done" });
      return { status: 200, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByText("Moving from This machine to berlin failed")).toBeTruthy());
    expect(screen.getByText("The server did not report running on the target in time.")).toBeTruthy();
    const left = screen.getByTestId("move-left");
    expect(within(left).getByText("Left on berlin: 1 GB (0 backups)")).toBeTruthy();
    expect(
      within(left).getByText(
        "The server is back on This machine. Its folder on berlin was set aside; it may hold newer data than the copy on This machine.",
      ),
    ).toBeTruthy();
    expect(within(left).queryByRole("button", { name: "Back to the state before the move" })).toBeNull();

    fireEvent.click(within(left).getByRole("button", { name: "Confirm move" }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(
        "The server's data on berlin is deleted for good, with everything that happened there since the move.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete the copy" }));
    await waitFor(() => expect(posts().map((p) => p.key)).toEqual(["POST /api/servers/s1/move/confirm"]));
  });

  it("after going back, says the newer data on the target is what a confirmation deletes", async () => {
    await showMove(
      view({ state: "reverted", step: "done", left: { host: ON_BERLIN, bytes: GB, backups: 0 }, canConfirm: true }),
      "Back on This machine.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm move" }));
    expect(
      within(screen.getByRole("dialog")).getByText(
        "The server's data on berlin is deleted for good, with everything that happened there since the move.",
      ),
    ).toBeTruthy();
  });

  it("shows why going back did not end as it should", async () => {
    await showMove(
      view({
        state: "reverted",
        step: "done",
        errorCode: "REVERT_NOT_STARTED",
        left: { host: ON_BERLIN, bytes: GB, backups: 0 },
        canConfirm: true,
      }),
      "Back on This machine.",
    );
    expect(
      screen.getByText("The server is back on the host it came from, but could not be started there."),
    ).toBeTruthy();
  });

  it("shows the reason a going back or a confirmation is stuck, not only a spinner", async () => {
    const { unmount } = await showMove(
      view({ state: "reverting", step: "revertRestoring", errorCode: "HOST_UNREACHABLE", error: "berlin is offline" }),
      "Going back from berlin to This machine",
    );
    expect(screen.getByText("Restoring the copy on the old host")).toBeTruthy();
    expect(screen.getByText("A host could not be reached.")).toBeTruthy();
    unmount();

    await showMove(
      view({
        state: "confirming",
        step: "done",
        errorCode: "NOT_THE_MOVES_FOLDER",
        left: { host: LOCAL, bytes: GB, backups: 0 },
      }),
      "Deleting the copy on This machine…",
    );
    expect(screen.getByText("A host refused: the folder there is not this move's.")).toBeTruthy();
  });

  it("says that a move waits for a host to be reachable again, and goes on then", async () => {
    await showMove(
      view({ state: "moving", step: "switched", waitingFor: { id: BERLIN, name: "berlin", online: false } }),
      "Moving from This machine to berlin",
    );
    expect(screen.getByText("Waiting for berlin to be reachable again; the move goes on then.")).toBeTruthy();
  });

  it("offers to give up only to who may", async () => {
    await showMove(
      view({ state: "reverting", step: "revertRestoring", errorCode: "HOST_UNREACHABLE", canGiveUp: false }),
      "A host could not be reached.",
    );
    expect(screen.queryByRole("button", { name: "Give up" })).toBeNull();
  });

  it("gives up a confirmation that keeps failing, after saying what stays on the host", async () => {
    let move = view({
      state: "confirming",
      step: "done",
      errorCode: "HOST_UNREACHABLE",
      left: { host: LOCAL, bytes: GB, backups: 1 },
      canGiveUp: true,
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/give-up"] = () => {
      move = view({
        state: "confirmed",
        step: "done",
        errorCode: "MOVE_GIVEN_UP",
        givenUp: { host: LOCAL, folder: ".aethera-left-m1", archives: ["survival-2026-12-01.tar.gz"], archiveCount: 1 },
      });
      return { status: 202, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Give up" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Give up" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Give up the confirmation?")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "The panel stops trying to delete the copy on This machine. What is left of it stays there, and an admin removes it by hand: this page lists it afterwards.",
      ),
    ).toBeTruthy();
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Give up" }));

    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/give-up", body: undefined }]),
    );
    await waitFor(() => expect(screen.getByText("The confirmation of the move was given up.")).toBeTruthy());
    expect(toast.success).toHaveBeenCalledWith("The move was given up");
    expect(router.refresh).toHaveBeenCalled();
  });

  it("gives up going back, saying the move stays as it was", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({ state: "reverting", step: "revertRestoring", errorCode: "HOST_UNREACHABLE", canGiveUp: true }),
      },
    });
    routes["POST /api/servers/s1/move/give-up"] = () => ({ status: 202, body: { move: view({ state: "moved", step: "done" }) } });
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Give up" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Give up" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Give up going back?")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "The panel stops going back to This machine. The move stays as it was before going back started.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Give up" }));
    await waitFor(() => expect(posts().map((p) => p.key)).toEqual(["POST /api/servers/s1/move/give-up"]));
  });

  it("says that a give-up waits for the try that runs now, and does not offer it again meanwhile (#93)", async () => {
    let move = view({ state: "reverting", step: "revertRestoring", errorCode: "HOST_UNREACHABLE", canGiveUp: true });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/give-up"] = () => {
      move = view({ state: "reverting", step: "revertRestoring", errorCode: "HOST_UNREACHABLE", givingUp: true });
      return { status: 202, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Give up" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Give up" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Give up" }));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "The move is given up as soon as the try that runs now has ended.",
      ),
    );
    await waitFor(() =>
      expect(screen.getByText("An admin gave this up: it ends as soon as the try that runs now has ended.")).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: "Give up" })).toBeNull();
  });

  it("says why giving up was refused", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({ state: "reverting", step: "revertRestoring", errorCode: "HOST_UNREACHABLE", canGiveUp: true }),
      },
    });
    routes["POST /api/servers/s1/move/give-up"] = () => ({ status: 409, body: { error: "The move goes on already" } });
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Give up" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Give up" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Give up" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The move goes on already"));
  });

  it("says that going back stopped as the folder on the target lost the move's mark, and sets it aside anyway", async () => {
    const stalled = (over: Partial<MoveView>) =>
      view({
        state: "reverting",
        step: "revertSettingAside",
        errorCode: "MOVE_MARK_MISSING",
        errorParams: { host: "berlin" },
        error: "The folder is not this move's: it holds no mark of a move",
        canGiveUp: true,
        ...over,
      });
    let move = stalled({ canMarkAgain: true });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/mark-again"] = () => {
      move = stalled({ errorCode: null, errorParams: null, error: null, canGiveUp: false });
      return { status: 202, body: { move } };
    };
    renderStatus();
    await waitFor(() =>
      expect(
        screen.getByText(
          "The server's folder on berlin no longer carries this move's mark (taken out by hand, by a plugin or by restoring an older backup), so it is not set aside.",
        ),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(/^Details:/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Set aside anyway" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Set the folder aside anyway?")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "The server's folder on berlin is marked for this move again, and going back goes on: the folder is set aside there and kept until you confirm. Only do this if it is the server's own folder.",
      ),
    ).toBeTruthy();
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Set aside anyway" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/mark-again", body: undefined }]),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("The folder on berlin is set aside"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Set aside anyway" })).toBeNull());
  });

  it("offers to set the folder aside anyway only to who may, and names the panel's machine in its words", async () => {
    await showMove(
      view({
        state: "reverting",
        step: "revertSettingAside",
        from: ON_BERLIN,
        to: LOCAL,
        errorCode: "MOVE_MARK_MISSING",
        errorParams: { host: "local" },
        canMarkAgain: false,
      }),
      "The server's folder on This machine no longer carries this move's mark (taken out by hand, by a plugin or by restoring an older backup), so it is not set aside.",
    );
    expect(screen.queryByRole("button", { name: "Set aside anyway" })).toBeNull();
  });

  it("says that the server's folder is put back once the host it came from can be reached", async () => {
    await showMove(
      view({ state: "failed", step: "returning", errorCode: "TARGET_REVOKED", from: ON_BERLIN, to: LOCAL, pending: ["restoreAsideOnSource"] }),
      "Moving from berlin to This machine failed",
    );
    expect(screen.getByText("The server's folder on berlin is put back as soon as berlin can be reached.")).toBeTruthy();
    expect(screen.getByText("Cleanup waits for berlin to be reachable.")).toBeTruthy();
    expect(screen.queryByText("Cleanup waits for This machine to be reachable.")).toBeNull();
  });

  it("lists what a given-up confirmation left on a host, for an admin to remove by hand", async () => {
    await showMove(
      view({
        state: "confirmed",
        step: "done",
        errorCode: "MOVE_GIVEN_UP",
        givenUp: {
          host: ON_BERLIN,
          folder: ".aethera-left-m1",
          archives: ["survival-2026-12-01.tar.gz", "survival-2026-12-02.tar.gz"],
          archiveCount: 2,
        },
      }),
      "The confirmation of the move was given up.",
    );
    expect(screen.getByText("Left on berlin until an admin removes it by hand:")).toBeTruthy();
    expect(screen.getByText(".aethera-left-m1")).toBeTruthy();
    expect(screen.getByText("survival-2026-12-01.tar.gz")).toBeTruthy();
    expect(screen.getByText("survival-2026-12-02.tar.gz")).toBeTruthy();
  });

  it("tells one who may not see the server's backups how many a given-up confirmation left, not their names (#140)", async () => {
    await showMove(
      view({
        state: "confirmed",
        step: "done",
        errorCode: "MOVE_GIVEN_UP",
        givenUp: { host: ON_BERLIN, folder: null, archives: [], archiveCount: 2 },
      }),
      "The confirmation of the move was given up.",
    );
    expect(screen.getByText("Left on berlin until an admin removes it by hand:")).toBeTruthy();
    expect(screen.getByText("2 backups")).toBeTruthy();
  });
});

describe("the follow-ups of a move (#69)", () => {
  it("says how much of its copy passed, in bytes, while it copies", async () => {
    await showMove(
      view({ state: "moving", step: "copying", copy: { bytes: 3 * GB, total: 12 * GB } }),
      "Moving from This machine to berlin",
    );
    expect(screen.getByText("3 GB of 12 GB copied (25%)")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Copy progress" }).getAttribute("aria-valuenow")).toBe("25");
  });

  it("offers an admin to stop waiting for a cleanup, saying nothing is deleted, and lists what it left where", async () => {
    let move = view({ state: "confirmed", step: "done", pending: ["removeCopies"], canGiveUpWait: true, giveUpWaitHosts: [ON_BERLIN] });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/give-up-wait"] = () => {
      move = view({
        state: "confirmed",
        step: "done",
        waitGivenUp: [
          {
            cleanup: "removeCopies",
            host: ON_BERLIN,
            folder: null,
            archives: ["s1/backup-0.tar.gz"],
            archiveCount: 1,
            at: "2026-12-06T11:00:00.000Z",
          },
        ],
      });
      return { status: 200, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop waiting" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/What it would have set aside or removed there stays where it is/)).toBeTruthy();
    expect(within(dialog).getByText(/Nothing is deleted\./)).toBeTruthy();
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop waiting" }));

    await waitFor(() => expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/give-up-wait", body: undefined }]));
    await waitFor(() => expect(screen.getByText("An admin stopped waiting for a cleanup of this move.")).toBeTruthy());
    expect(screen.getByText("Left on berlin until an admin removes it by hand:")).toBeTruthy();
    expect(screen.getByText("s1/backup-0.tar.gz")).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("No longer waiting; what was left is listed");
  });

  it("does not offer to stop waiting to one who may not", async () => {
    await showMove(
      view({ state: "moved", step: "done", pending: ["removeCopies"], canGiveUpWait: false }),
      "Cleanup waits for berlin to be reachable.",
    );
    expect(screen.queryByRole("button", { name: "Stop waiting" })).toBeNull();
  });

  it("lists the backups made on the target after going back, and moves them back or keeps them", async () => {
    const backups = {
      items: [{ id: "b1", name: "survival-2026-12-07.tar.gz", size: GB, createdAt: "2026-12-07T10:00:00.000Z" }],
      count: 1,
      moving: false,
      canMoveBack: true,
      canKeep: true,
      failed: [],
    };
    let move = view({ state: "reverted", step: "done", targetBackups: backups });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/target-backups"] = (init) => {
      const body = JSON.parse(String(init?.body)) as { action: string };
      move = view({
        state: "reverted",
        step: "done",
        targetBackups: body.action === "back" ? { ...backups, moving: true, canMoveBack: false, canKeep: false } : null,
      });
      return { status: body.action === "back" ? 202 : 200, body: { move } };
    };
    renderStatus();
    await waitFor(() =>
      expect(
        screen.getByText("Backups were made on berlin while the server was there. They stay there unless you move them back."),
      ).toBeTruthy(),
    );
    expect(screen.getByText("survival-2026-12-07.tar.gz")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move back to This machine" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/target-backups", body: { action: "back" } }]),
    );
    await waitFor(() => expect(screen.getByText("Moving the backups made on berlin back to This machine…")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Keep on berlin" })).toBeNull();
  });

  it("keeps the backups made on the target where they are when asked to", async () => {
    let move = view({
      state: "reverted",
      step: "done",
      targetBackups: {
        items: [{ id: "b1", name: "survival-2026-12-07.tar.gz", size: null, createdAt: "2026-12-07T10:00:00.000Z" }],
        count: 1,
        moving: false,
        canMoveBack: false,
        canKeep: true,
        failed: [{ id: "b0", name: "survival-2026-12-06.tar.gz", error: "The copy of the backup survival-2026-12-06.tar.gz on the source is not the same as the target's" }],
      },
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/target-backups"] = () => {
      move = view({ state: "reverted", step: "done" });
      return { status: 200, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Keep on berlin" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Move back to This machine" })).toBeNull();
    expect(screen.getByText("Some backups could not be moved back, or their old copy stayed on the target:")).toBeTruthy();
    expect(screen.getByText("survival-2026-12-06.tar.gz")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep on berlin" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/target-backups", body: { action: "keep" } }]),
    );
    expect(toast.success).toHaveBeenCalledWith("The backups stay on berlin");
  });

  it("says a restore its node may still run, with the last progress the panel saw of it", async () => {
    const { RestoreOnNode } = await import("@/components/servers/restore-on-node");
    render(
      <RestoreOnNode
        node="berlin"
        restore={{ since: "2026-12-06T10:00:00.000Z", percent: 63, message: "Extracting world", at: "2026-12-06T10:05:00.000Z", detailed: true }}
      />,
    );
    expect(screen.getByText(/A backup is being restored into this server on berlin/)).toBeTruthy();
    expect(screen.getByText(/Last seen: 63% Extracting world/)).toBeTruthy();
    cleanup();
    render(<RestoreOnNode node="berlin" restore={{ since: "2026-12-06T10:00:00.000Z", percent: null, message: null, at: null, detailed: true }} />);
    expect(screen.getByText("The panel saw no progress of it, and the node does not say how far it is.")).toBeTruthy();
  });

  it("says how far a restore is now when its node says it, and looks again sooner", async () => {
    const { RestoreOnNode } = await import("@/components/servers/restore-on-node");
    const restore = { since: "2026-12-06T10:00:00.000Z", at: "2026-12-06T10:05:00.000Z", detailed: true, live: true as const };
    vi.useFakeTimers();
    try {
      render(<RestoreOnNode node="berlin" restore={{ ...restore, percent: 63, message: "Extracting world" }} />);
      expect(screen.getByText("Now: 63% Extracting world")).toBeTruthy();
      expect(screen.getByText(/The node goes on with it/)).toBeTruthy();
      expect(screen.queryByText(/Last seen/)).toBeNull();
      const bar = screen.getByRole("progressbar");
      expect(bar.getAttribute("aria-valuenow")).toBe("63");
      expect(bar.getAttribute("aria-label")).toBe("Restore progress");
      const before = router.refresh.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(router.refresh).toHaveBeenCalledTimes(before + 1);
    } finally {
      vi.useRealTimers();
    }
    cleanup();
    render(<RestoreOnNode node="berlin" restore={{ ...restore, percent: null, message: null, at: null }} />);
    expect(screen.getByText("The node has said no progress of it yet.")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});

describe("the follow-ups of a move, round 1 of their review (#69)", () => {
  it("says how much of its copy passed without a total while a backup's size is not known yet (beh 5)", async () => {
    await showMove(
      view({ state: "moving", step: "copying", copy: { bytes: 3 * GB, total: null } }),
      "Moving from This machine to berlin",
    );
    expect(screen.getByText("3 GB copied so far")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
  });

  it("names in its question only the hosts whose cleanups it stops waiting for (beh 8)", async () => {
    routes["GET /api/servers/s1/move"] = () => ({
      status: 200,
      body: {
        move: view({
          state: "moved",
          step: "done",
          pending: ["removeCopies", "restartOnSource"],
          canGiveUpWait: true,
          giveUpWaitHosts: [ON_BERLIN],
        }),
      },
    });
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop waiting" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/The cleanup that waits for berlin is given up\./)).toBeTruthy();
    expect(within(dialog).queryByText(/This machine/)).toBeNull();
  });

  it("says only how many backups were made on the target, or left by a cleanup, to one who may not see them (sec 5)", async () => {
    await showMove(
      view({
        state: "reverted",
        step: "done",
        targetBackups: { items: [], count: 2, moving: false, canMoveBack: false, canKeep: false, failed: [] },
        waitGivenUp: [
          { cleanup: "removeCopies", host: ON_BERLIN, folder: null, archives: [], archiveCount: 3, at: "2026-12-06T11:00:00.000Z" },
        ],
      }),
      "Backups were made on berlin while the server was there. They stay there unless you move them back.",
    );
    expect(screen.getByText("2 backups")).toBeTruthy();
    expect(screen.getByText("3 backups")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Keep on|Dismiss/ })).toBeNull();
  });

  it("offers to dismiss what moving the backups back could not do once none are left to keep (beh 8)", async () => {
    let move = view({
      state: "reverted",
      step: "done",
      targetBackups: {
        items: [],
        count: 0,
        moving: false,
        canMoveBack: false,
        canKeep: true,
        failed: [{ id: "b0", name: "survival-2026-12-06.tar.gz", error: "Moved back; its old copy on the target could not be removed" }],
      },
    });
    routes["GET /api/servers/s1/move"] = () => ({ status: 200, body: { move } });
    routes["POST /api/servers/s1/move/target-backups"] = () => {
      move = view({ state: "reverted", step: "done" });
      return { status: 200, body: { move } };
    };
    renderStatus();
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Keep on berlin" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: "POST /api/servers/s1/move/target-backups", body: { action: "keep" } }]),
    );
    expect(toast.success).toHaveBeenCalledWith("Dismissed");
  });

  it("looks again while a restore on a node is shown, so it goes once the node says it ended (beh 2)", async () => {
    const { RestoreOnNode } = await import("@/components/servers/restore-on-node");
    vi.useFakeTimers();
    try {
      const shown = render(
        <RestoreOnNode
          node="berlin"
          restore={{ since: "2026-12-06T10:00:00.000Z", percent: 63, message: "Extracting world", at: "2026-12-06T10:05:00.000Z", detailed: true }}
        />,
      );
      expect(router.refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(router.refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(router.refresh).toHaveBeenCalledTimes(2);
      shown.unmount();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(router.refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a restore's progress only to who may see the server's backups (sec 5)", async () => {
    const { RestoreOnNode } = await import("@/components/servers/restore-on-node");
    render(
      <RestoreOnNode node="berlin" restore={{ since: "2026-12-06T10:00:00.000Z", percent: null, message: null, at: null, detailed: false }} />,
    );
    expect(screen.getByText(/A backup is being restored into this server on berlin/)).toBeTruthy();
    expect(screen.queryByText(/Last seen/)).toBeNull();
    expect(screen.queryByText(/The panel saw no progress of it/)).toBeNull();
  });
});

describe("the follow-ups of a move, round 2 of their review (#69)", () => {
  it("lists one backup twice when two tries said something of it, each line its own (2)", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      routes["GET /api/servers/s1/move"] = () => ({
        status: 200,
        body: {
          move: view({
            state: "reverted",
            step: "done",
            targetBackups: {
              items: [{ id: "b1", name: "survival.tar.gz", size: 10, createdAt: "2026-12-07T10:00:00.000Z" }],
              count: 1,
              moving: false,
              canMoveBack: true,
              canKeep: true,
              failed: [
                { id: "b1", name: "survival.tar.gz", error: "An earlier try that was cut off may have left a copy without a record on the source (x/survival.tar.gz)" },
                { id: "b1", name: "survival.tar.gz", error: "The copy of the backup survival.tar.gz on the source is not the same as the target's" },
              ],
            },
          }),
        },
      });
      renderStatus();
      await waitFor(() => expect(screen.getByText(/An earlier try that was cut off/)).toBeTruthy());
      expect(screen.getByText(/is not the same as the target's/)).toBeTruthy();
      expect(said.mock.calls.some((call) => call.some((part) => /same key/.test(String(part))))).toBe(false);
    } finally {
      said.mockRestore();
    }
  });
});
