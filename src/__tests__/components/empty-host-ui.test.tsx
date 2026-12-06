// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { EmptyRunView } from "@/lib/moves/types";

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

function run(over: Partial<EmptyRunView>): EmptyRunView {
  return {
    id: "r1",
    state: "running",
    from: { id: BERLIN, name: "berlin", online: true },
    to: { id: "local", name: null, online: true },
    items: [
      { kind: "server", id: "s1", name: "Survival", projectKey: "proj", state: "moved", reason: null },
      { kind: "server", id: "s2", name: "Creative", projectKey: "proj", state: "moving", reason: null },
      { kind: "server", id: "s3", name: "Lobby", projectKey: "proj", state: "skipped", reason: "Port 25565 is taken on the target" },
      { kind: "backup", id: "b1", name: "old-world.tar.gz", projectKey: null, state: "waiting", reason: null },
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
      items: [{ kind: "server", id: "s1", name: "Survival", projectKey: "proj", state: "failed", reason: "Not enough disk" }],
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
      items: [{ kind: "server", id: "s1", name: "Survival", projectKey: "proj", state: "moved", reason: null }],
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
});
