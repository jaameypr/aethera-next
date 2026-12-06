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
    logLines: [],
    left: null,
    pending: [],
    canConfirm: false,
    canRevert: false,
    runId: null,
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

function renderCard(currentHost = "local", disabled = false) {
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
    expect(toast.error).toHaveBeenCalledWith("The server's port is taken on the target host.", {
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
      expect(toast.error).toHaveBeenCalledWith("The server's port is taken on the target host.", {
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
