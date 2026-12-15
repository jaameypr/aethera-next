// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { EmptyRunItemView, EmptyRunView } from "@/lib/moves/types";

// Admin → Nodes → "Empty this host": every row has it, the dialog offers the
// other hosts, and the run is shown under the row with each server's state,
// a stop between two servers and the one confirmation at the end.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { NodesPanel } from "@/components/admin/nodes-panel";
import { EmptyHostRun } from "@/components/admin/empty-host-run";
import { NodeRemoveDialog } from "@/components/admin/node-remove-dialog";

const GB = 2 ** 30;
const LOCAL = {
  id: "local",
  online: true as const,
  version: "1.2.3",
  capacity: { memory: { total: 16 * GB, free: 8 * GB }, cores: 8, disk: { data: { total: 500 * GB, free: 200 * GB }, backup: null } },
};
const node = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  state: "active" as const,
  online: true,
  runnerVersion: "1.2.3",
  hostname: null,
  keyFingerprint: null,
  capacity: { memory: { total: 4 * GB, free: 2 * GB }, cores: 2, disk: { data: null, backup: null } },
  capacityAt: new Date().toISOString(),
  lastSeenAt: new Date().toISOString(),
  enrolledAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  ...over,
});
const BERLIN = "65f0000000000000000000a1";
const HAMBURG = "65f0000000000000000000b2";
const KIEL = "65f0000000000000000000c3";
const NODES = [
  node(BERLIN, "berlin"),
  node(HAMBURG, "hamburg", { online: false }),
  node(KIEL, "kiel", { state: "revoked", online: false }),
];
const PROJECTS = [{ key: "proj", name: "Survival Project" }];

function item(over: Partial<EmptyRunItemView> & Pick<EmptyRunItemView, "id" | "name" | "state">): EmptyRunItemView {
  return {
    kind: "server",
    projectKey: "proj",
    reason: null,
    reasonCode: null,
    reasonParams: null,
    left: null,
    confirmBlocked: null,
    canPickPort: false,
    ...over,
  };
}

function run(over: Partial<EmptyRunView>): EmptyRunView {
  return {
    id: "r1",
    state: "running",
    from: { id: BERLIN, name: "berlin", online: true },
    to: { id: "local", name: null, online: true },
    items: [
      item({ id: "s1", name: "Survival", state: "moved", left: "source" }),
      item({ id: "s2", name: "Creative", state: "moving" }),
      item({ id: "s3", name: "Lobby", state: "skipped", reason: "Port 25565 is taken on the target" }),
      item({ kind: "backup", id: "b1", name: "old-world.tar.gz", projectKey: null, state: "waiting" }),
    ],
    startedAt: "2026-12-06T10:00:00.000Z",
    finishedAt: null,
    canConfirm: false,
    canStop: true,
    ...over,
  };
}

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
let sent: { key: string; body: unknown }[];

beforeEach(() => {
  sent = [];
  routes = {
    "GET /api/nodes": () => ({ status: 200, body: { local: LOCAL, nodes: NODES } }),
    "GET /api/nodes/local/empty": () => ({ status: 200, body: { run: null } }),
    [`GET /api/nodes/${BERLIN}/empty`]: () => ({ status: 200, body: { run: null } }),
    [`GET /api/nodes/${HAMBURG}/empty`]: () => ({ status: 200, body: { run: null } }),
  };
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
const renderPanel = () =>
  render(<NodesPanel initialLocal={LOCAL} initialNodes={NODES} setup={{ ready: true }} projects={PROJECTS} />);

describe("Empty this host", () => {
  it("is on the row of the panel's machine and of each active node, not on a revoked one", async () => {
    renderPanel();
    const rows = screen.getAllByTestId("node-row");
    expect(within(rows[0]).getByRole("button", { name: "Empty this host This machine" })).toBeTruthy();
    expect(within(rows[1]).getByRole("button", { name: "Empty this host berlin" })).toBeTruthy();
    // An offline node cannot send its servers anywhere.
    expect((within(rows[2]).getByRole("button", { name: "Empty this host hamburg" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(rows[3]).queryByRole("button", { name: /Empty this host/ })).toBeNull();
    await waitFor(() => expect(sent.map((s) => s.key)).toContain(`GET /api/nodes/${BERLIN}/empty`));
  });

  it("cannot empty the panel's machine while there is no node to move to", async () => {
    render(<NodesPanel initialLocal={LOCAL} initialNodes={[]} setup={{ ready: true }} />);
    const button = screen.getByRole("button", { name: "Empty this host This machine" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await waitFor(() => expect(sent.map((s) => s.key)).toContain("GET /api/nodes/local/empty"));
  });

  it("offers the other active hosts as the target, an offline one only shown, and says what happens", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Empty this host berlin" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Empty berlin")).toBeTruthy();
    const targets = within(dialog).getAllByTestId("target-host") as HTMLButtonElement[];
    expect(targets.map((t) => t.textContent)).toEqual([
      expect.stringContaining("This machine"),
      expect.stringContaining("hamburg"),
    ]);
    expect(targets[0].disabled).toBe(false);
    expect(targets[1].disabled).toBe(true);
    expect(within(dialog).getByText(/one after another, with its backups and the backups of deleted servers/)).toBeTruthy();
    expect(within(dialog).getByText(/The copies on this host stay until you confirm once at the end\./)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Empty host" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(sent.map((s) => s.key)).toContain(`GET /api/nodes/${BERLIN}/empty`));
  });

  it("does not offer the panel's machine as the target while it is switched off", async () => {
    render(
      <NodesPanel initialLocal={{ ...LOCAL, switchedOff: true }} initialNodes={NODES} setup={{ ready: true }} projects={PROJECTS} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Empty this host berlin" }));
    const dialog = screen.getByRole("dialog");
    const targets = within(dialog).getAllByTestId("target-host");
    expect(targets.map((t) => t.textContent)).toEqual([expect.stringContaining("hamburg")]);
    await waitFor(() => expect(sent.map((s) => s.key)).toContain(`GET /api/nodes/${BERLIN}/empty`));
  });

  it("starts the run to the chosen host and shows it under the row", async () => {
    let current: EmptyRunView | null = null;
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: current } });
    routes[`POST /api/nodes/${BERLIN}/empty`] = () => {
      current = run({});
      return { status: 202, body: { run: current } };
    };
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Empty this host berlin" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getAllByTestId("target-host")[0]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Move everything to This machine" }));

    await waitFor(() => expect(posts()).toEqual([{ key: `POST /api/nodes/${BERLIN}/empty`, body: { to: "local" } }]));
    expect(toast.success).toHaveBeenCalledWith("Emptying berlin: everything goes to This machine");
    const berlinRow = screen.getAllByTestId("node-row")[1];
    await waitFor(() => expect(within(berlinRow).getByText("Empty this host: berlin → This machine")).toBeTruthy());
    // A run goes on: the row's action waits for it.
    await waitFor(() =>
      expect((within(berlinRow).getByRole("button", { name: "Empty this host berlin" }) as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it("says that an earlier run of the host waits for its confirmation when a new one is refused for it", async () => {
    routes[`POST /api/nodes/${BERLIN}/empty`] = () => ({
      status: 409,
      body: { error: "An earlier run of this host waits for its confirmation", code: "EMPTY_UNCONFIRMED" },
    });
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Empty this host berlin" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getAllByTestId("target-host")[0]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Move everything to This machine" }));

    const said =
      "An earlier run of this host waits for its confirmation. Confirm it under the host's row first.";
    await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe(said));
    expect(toast.error).toHaveBeenCalledWith(said, {
      description: "An earlier run of this host waits for its confirmation",
    });
    // The dialog stays open: another target does not help, and nothing was started.
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("the run under a host's row", () => {
  it("lists each server and backup with its project, state and the reason it was skipped", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: run({}) } });
    render(<EmptyHostRun hostId={BERLIN} projects={PROJECTS} pollMs={20} />);
    await waitFor(() => expect(screen.getAllByTestId("empty-item")).toHaveLength(4));
    const [survival, creative, lobby, backup] = screen.getAllByTestId("empty-item");
    expect(within(survival).getByText("Survival")).toBeTruthy();
    expect(within(survival).getByText("Survival Project")).toBeTruthy();
    expect(within(survival).getByText("Moved")).toBeTruthy();
    expect(within(creative).getByText("Moving")).toBeTruthy();
    expect(within(lobby).getByText("Skipped")).toBeTruthy();
    expect(within(lobby).getByText("Port 25565 is taken on the target")).toBeTruthy();
    expect(within(backup).getByText("old-world.tar.gz")).toBeTruthy();
    expect(within(backup).getByText("Backup of a deleted server")).toBeTruthy();
    expect(within(backup).getByText("Waiting")).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText("Moved: 1 · Failed: 0 · Skipped: 1 · Left to do: 2")).toBeTruthy();
  });

  it("asks again while the run goes on, and stops asking when it is done", async () => {
    let current = run({});
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: current } });
    const settled = vi.fn();
    render(<EmptyHostRun hostId={BERLIN} pollMs={20} onSettled={settled} />);
    await waitFor(() => expect(screen.getByText("Running")).toBeTruthy());

    current = run({
      state: "done",
      canStop: false,
      canConfirm: true,
      items: [item({ id: "s1", name: "Survival", state: "failed", reason: "Not enough disk" })],
    });
    await waitFor(() => expect(screen.getByText("Done")).toBeTruthy());
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("Not enough disk")).toBeTruthy();
    expect(settled).toHaveBeenCalledTimes(1);

    const asked = sent.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(sent.length).toBe(asked);
  });

  it("stops after the server it moves now", async () => {
    let current = run({});
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: current } });
    routes[`POST /api/nodes/${BERLIN}/empty/stop`] = () => {
      current = run({ state: "stopping", canStop: false });
      return { status: 200, body: { run: current } };
    };
    render(<EmptyHostRun hostId={BERLIN} pollMs={20} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Stop after this server" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Stop after this server" }));
    await waitFor(() => expect(posts().map((p) => p.key)).toEqual([`POST /api/nodes/${BERLIN}/empty/stop`]));
    await waitFor(() => expect(screen.getByText("Stops after this server")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Stop after this server" })).toBeNull();
  });

  it("deletes the copies on the emptied host only after the one confirmation", async () => {
    let current = run({
      state: "done",
      canStop: false,
      canConfirm: true,
      items: [item({ id: "s1", name: "Survival", state: "moved", left: "source" })],
    });
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: current } });
    routes[`POST /api/nodes/${BERLIN}/empty/confirm`] = () => {
      current = { ...current, state: "confirmed", canConfirm: false };
      return { status: 200, body: { run: current } };
    };
    render(<EmptyHostRun hostId={BERLIN} pollMs={20} />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Confirm and delete the copies on berlin" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm and delete the copies on berlin" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Delete the copies on berlin?")).toBeTruthy();
    expect(within(dialog).getByText(/What was moved stays on This machine\./)).toBeTruthy();
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete the copies" }));

    await waitFor(() => expect(posts().map((p) => p.key)).toEqual([`POST /api/nodes/${BERLIN}/empty/confirm`]));
    await waitFor(() =>
      expect(
        screen.getByText("Confirmed: what was moved stays on This machine, the copies on berlin are deleted."),
      ).toBeTruthy(),
    );
    expect(toast.success).toHaveBeenCalledWith("Confirmed: the copies on berlin are deleted");
  });

  it("shows nothing for a run confirmed earlier", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: { run: run({ state: "confirmed", canStop: false }) },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(sent.map((s) => s.key)).toContain(`GET /api/nodes/${BERLIN}/empty`));
    expect(screen.queryByTestId("empty-run")).toBeNull();
  });

  it("says that a run the panel's restart ended was interrupted", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: { run: run({ state: "interrupted", canStop: false, canConfirm: true }) },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(screen.getByText("Interrupted")).toBeTruthy());
    expect(screen.getByText(/The panel restarted during the run/)).toBeTruthy();
  });

  it("says why an item was skipped or failed in the user's words, the panel's English as the fallback", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: {
        run: run({
          state: "done",
          canStop: false,
          items: [
            item({ id: "s1", name: "Survival", state: "skipped", reasonCode: "PORT_IN_USE", reasonParams: { port: 25570 }, reason: "port clash" }),
            item({ id: "s2", name: "Creative", state: "failed", reasonCode: "MOVE_VERIFY_FAILED", reason: "digest mismatch" }),
            item({ id: "s3", name: "Lobby", state: "failed", reasonCode: "MOVE_HOST_ERROR", reason: "EACCES: permission denied" }),
            item({ id: "s4", name: "Hub", state: "failed", reasonCode: "SOMETHING_NEW", reason: "A new kind of failure" }),
            item({ kind: "backup", id: "b1", name: "old.tar.gz", projectKey: null, state: "skipped", reasonCode: "BACKUP_CHANGED", reason: "changed" }),
          ],
        }),
      },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(screen.getAllByTestId("empty-item")).toHaveLength(5));
    const [survival, creative, lobby, hub, backup] = screen.getAllByTestId("empty-item");
    expect(within(survival).getByText("Port 25570 is taken on the target.")).toBeTruthy();
    expect(within(survival).queryByText("port clash")).toBeNull();
    expect(within(creative).getByText("The copy on the target is not the same as the source.")).toBeTruthy();
    expect(within(creative).queryByText(/digest mismatch/)).toBeNull();
    expect(within(lobby).getByText("A host reported an error.")).toBeTruthy();
    expect(within(lobby).getByText("Details: EACCES: permission denied")).toBeTruthy();
    expect(within(hub).getByText("A new kind of failure")).toBeTruthy();
    expect(within(backup).getByText("The backup changed while it was copied.")).toBeTruthy();
  });

  it("lists what the confirmation could not confirm yet, and keeps offering it", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: {
        run: run({
          state: "done",
          canStop: false,
          canConfirm: true,
          items: [
            item({ id: "s1", name: "Survival", state: "moved", left: "source" }),
            item({ id: "s2", name: "Creative", state: "moved", left: "source", confirmBlocked: { code: "CLEANUP_PENDING", detail: null } }),
            item({ id: "s3", name: "Lobby", state: "moved", left: "source", confirmBlocked: { code: "HOST_UNREACHABLE", detail: null } }),
            item({ id: "s4", name: "Hub", state: "moved", left: "source", confirmBlocked: { code: "CONFIRM_FAILED", detail: "EBUSY: resource busy" } }),
          ],
        }),
      },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(screen.getAllByTestId("empty-item")).toHaveLength(4));
    const [survival, creative, lobby, hub] = screen.getAllByTestId("empty-item");
    expect(within(survival).queryByText(/Not confirmed yet/)).toBeNull();
    expect(within(creative).getByText("Not confirmed yet: a cleanup of its move still waits for a host.")).toBeTruthy();
    expect(within(lobby).getByText("Not confirmed yet: the host with its copy cannot be reached.")).toBeTruthy();
    expect(within(hub).getByText("Not confirmed yet: deleting its copy failed.")).toBeTruthy();
    expect(within(hub).getByText("Details: EBUSY: resource busy")).toBeTruthy();
    expect(screen.getByText("Not everything could be confirmed yet (3): see the list.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm and delete the copies on berlin" })).toBeTruthy();
  });

  it("does not hide a confirmed run while some of it could not be confirmed", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: {
        run: run({
          state: "confirmed",
          canStop: false,
          canConfirm: true,
          items: [
            item({ id: "s1", name: "Survival", state: "moved", left: "source" }),
            item({ id: "s2", name: "Creative", state: "moved", left: "source", confirmBlocked: { code: "HOST_UNREACHABLE", detail: null } }),
          ],
        }),
      },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(screen.getByTestId("empty-run")).toBeTruthy());
    expect(screen.getByText("Not confirmed yet: the host with its copy cannot be reached.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm and delete the copies on berlin" })).toBeTruthy();
  });

  it("says in the confirmation that the newer data on the target of the servers that went back is deleted", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: {
        run: run({
          state: "done",
          canStop: false,
          canConfirm: true,
          items: [
            item({ id: "s1", name: "Survival", state: "moved", left: "source" }),
            item({ id: "s2", name: "Creative", state: "failed", reasonCode: "MOVE_NOT_READY", left: "target" }),
            item({ id: "s3", name: "Lobby", state: "failed", reasonCode: "MOVE_NOT_READY", left: "target" }),
          ],
        }),
      },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm and delete what the run left" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Confirm and delete what the run left" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Delete what the run left?")).toBeTruthy();
    expect(
      within(dialog).getByText("The copies the run left on berlin are deleted for good. What was moved stays on This machine."),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(
        "2 servers went back to berlin. Their newer data on This machine is deleted for good, with everything that happened there since their move:",
      ),
    ).toBeTruthy();
    const names = within(dialog).getAllByRole("listitem").map((li) => li.textContent);
    expect(names).toEqual(["Creative", "Lobby"]);
  });

  it("names the one server that went back, and says nothing of copies on the emptied host when there are none", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: {
        run: run({
          state: "done",
          canStop: false,
          canConfirm: true,
          items: [item({ id: "s2", name: "Creative", state: "failed", reasonCode: "MOVE_NOT_READY", left: "target" })],
        }),
      },
    });
    render(<EmptyHostRun hostId={BERLIN} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm and delete what the run left" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Confirm and delete what the run left" }));
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(
        "Creative went back to berlin. Its newer data on This machine is deleted for good, with everything that happened there since its move.",
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/The copies the run left on berlin/)).toBeNull();
  });
});

describe("a server the run skipped for its port (#69)", () => {
  const skipped = (over: Partial<EmptyRunItemView> = {}) =>
    item({
      id: "s3",
      name: "Lobby",
      state: "skipped",
      reason: "Port 25565 is taken on the target",
      reasonCode: "PORT_IN_USE",
      reasonParams: { port: 25565, kind: "game", free: 25566 },
      canPickPort: true,
      ...over,
    });

  it("offers a free port once the run ended, and moves it there with the port the admin gives", async () => {
    let current = run({ state: "done", canStop: false, items: [skipped()] });
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: current } });
    routes[`POST /api/nodes/${BERLIN}/empty/port`] = () => {
      current = run({ state: "done", canStop: false, items: [item({ id: "s3", name: "Lobby", state: "moving" })] });
      return { status: 202, body: { run: current } };
    };
    render(<EmptyHostRun hostId={BERLIN} pollMs={20} />);
    await waitFor(() =>
      expect(screen.getByText("Port 25566 is free there: move it with that port, or give it another one.")).toBeTruthy(),
    );
    const input = screen.getByLabelText("Port for Lobby on the target") as HTMLInputElement;
    expect(input.value).toBe("25566");
    fireEvent.change(input, { target: { value: "25600" } });
    fireEvent.click(screen.getByRole("button", { name: "Move with this port" }));
    await waitFor(() =>
      expect(posts()).toEqual([{ key: `POST /api/nodes/${BERLIN}/empty/port`, body: { serverId: "s3", port: 25600 } }]),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Move with this port" })).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Lobby moves with port 25600");
  });

  it("says why a pick was refused when the server was deleted, or is reached by name now (round 2, 4)", async () => {
    let answer = { error: "The server was deleted", code: "SERVER_DELETED" };
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({ status: 200, body: { run: run({ state: "done", canStop: false, items: [skipped()] }) } });
    routes[`POST /api/nodes/${BERLIN}/empty/port`] = () => ({ status: 409, body: answer });
    render(<EmptyHostRun hostId={BERLIN} pollMs={20} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Move with this port" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Move with this port" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The server was deleted.", { description: "The server was deleted" }),
    );
    answer = { error: "The server is reached by name now; it needs no port of its own", code: "NO_PORT_NEEDED" };
    await waitFor(() => expect((screen.getByRole("button", { name: "Move with this port" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Move with this port" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("The server is reached by name now: it needs no port of its own.", {
        description: "The server is reached by name now; it needs no port of its own",
      }),
    );
  });

  it("offers nothing for a port it cannot pick for (its RCON port), or while the run goes on", async () => {
    routes[`GET /api/nodes/${BERLIN}/empty`] = () => ({
      status: 200,
      body: {
        run: run({
          items: [
            skipped({ canPickPort: false }),
            skipped({ id: "s4", name: "Hub", reasonParams: { port: 25575, kind: "rcon" }, canPickPort: false }),
          ],
        }),
      },
    });
    render(<EmptyHostRun hostId={BERLIN} pollMs={20} />);
    await waitFor(() => expect(screen.getByText("Lobby")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Move with this port" })).toBeNull();
  });
});

describe("a node's removal (#69)", () => {
  it("lists the copies restores left on it that the panel did not see removed, and removes none of them", async () => {
    routes[`GET /api/nodes/${KIEL}/remove`] = () => ({
      status: 200,
      body: {
        servers: 0,
        backups: 0,
        restoreCopies: [
          { location: "restores/1b2c.tar.gz", size: 3 * GB, serverName: "Lobby", createdAt: new Date().toISOString() },
          { location: "restores/9f8e.tar.gz", size: GB, serverName: null, createdAt: new Date().toISOString() },
        ],
      },
    });
    render(<NodeRemoveDialog node={{ id: KIEL, name: "kiel" }} onClose={vi.fn()} />);
    const list = await screen.findByTestId("node-restore-copies");
    expect(within(list).getByText(/there may still be copies of backups \(2\)/)).toBeTruthy();
    expect(within(list).getByText("restores/1b2c.tar.gz")).toBeTruthy();
    expect(within(list).getByText(/restored into Lobby/)).toBeTruthy();
    expect(within(list).getByText("restores/9f8e.tar.gz")).toBeTruthy();
    expect(posts()).toEqual([]);
  });

  it("says nothing of restore copies when none are left", async () => {
    routes[`GET /api/nodes/${KIEL}/remove`] = () => ({ status: 200, body: { servers: 0, backups: 0, restoreCopies: [] } });
    render(<NodeRemoveDialog node={{ id: KIEL, name: "kiel" }} onClose={vi.fn()} />);
    await waitFor(() => expect(sent.some((s) => s.key === `GET /api/nodes/${KIEL}/remove`)).toBe(true));
    expect(screen.queryByTestId("node-restore-copies")).toBeNull();
  });
});
