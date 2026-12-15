// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, fireEvent, cleanup, within } from "@testing-library/react";
import { PanelMovePanel } from "@/components/admin/panel-move-panel";
import type { PanelMoveView, PreparedView, PrepareView, RestoreReport } from "@/lib/panel-move/types";

// Admin → System → Move this panel: the checks hold the prepare button back,
// the choices are sent as they were made, a prepared move shows the commands
// to run, and a restored panel shows its report until maintenance is ended.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const MiB = 2 ** 20;
const EXPORT = "curl -fsSL https://raw.example/aethera-migrate.sh -o aethera-migrate.sh && sudo bash aethera-migrate.sh export";
const RESTORE = "curl -fsSL https://raw.example/install.sh | sudo bash -s -- --restore /path/to/bundle";
const POINT = "docker exec aethera-runner aethera-runner point https://new.example.com";

function prepareView(over: Partial<PrepareView> = {}): PrepareView {
  return {
    checks: { jobsRunning: 0, localServers: [], serverMovesPending: 0 },
    modules: [
      {
        moduleId: "wiki",
        name: "Wiki",
        version: "1.4.0",
        status: "running",
        builtLocally: true,
        volumes: ["aethera-mod-wiki-data"],
        database: "aethera_mod_wiki",
      },
    ],
    travels: {
      uploads: { count: 3, bytes: 2 * MiB },
      imports: { count: 1, bytes: 512 * MiB },
      localBackups: [
        { id: "b1", serverId: "s1", serverName: "survival", file: "/srv/backups/survival-2026-12-01.tar.gz", bytes: 5 * MiB },
        { id: "b2", serverId: "s9", serverName: null, file: "/srv/backups/gone-2026-11-01.tar.gz", bytes: null },
      ],
    },
    leftovers: [
      { name: "old-server-1", bytes: 3 * MiB, travels: true },
      { name: "moved-aside", bytes: null, travels: true },
    ],
    address: { current: "https://panel.example.com", tunnel: true },
    nodes: [
      { id: "n1", name: "berlin", online: true },
      { id: "n2", name: "hamburg", online: false },
    ],
    prepared: null,
    exportCommand: EXPORT,
    restoreCommand: RESTORE,
    pointCommand: null,
    panelVersion: "1.2.0",
    ...over,
  };
}

function preparedView(over: Partial<PreparedView> = {}): PreparedView {
  return {
    at: "2026-12-06T10:00:00.000Z",
    byName: "admin",
    address: { mode: "new", url: "https://new.example.com" },
    servers: "nodes",
    leftovers: [
      { name: "old-server-1", travels: false },
      { name: "moved-aside", travels: true },
    ],
    announced: { taken: ["berlin"], notReached: ["hamburg"] },
    exportedAt: null,
    ...over,
  };
}

function view(over: Partial<PanelMoveView> = {}, prepare: Partial<PrepareView> = {}): PanelMoveView {
  return { maintenance: null, prepare: prepareView(prepare), report: null, ...over };
}

function report(over: Partial<RestoreReport> = {}): RestoreReport {
  return {
    restoredAt: "2026-12-06T12:00:00.000Z",
    bundleCreatedAt: "2026-12-06T11:00:00.000Z",
    panelVersion: "1.2.0",
    fromGeneration: 3,
    generation: 4,
    includeLocalServers: false,
    localHostOff: false,
    counts: [
      { what: "users", bundle: 4, now: 4 },
      { what: "servers", bundle: 5, now: 5 },
    ],
    pieces: [
      { piece: "install", files: 4, bytes: 20_000, missing: 0 },
      { piece: "volume:aethera-mod-wiki-data", files: 10, bytes: 3 * MiB, missing: 0 },
    ],
    runners: [{ id: "n1", name: "berlin", online: true }],
    modules: [{ moduleId: "wiki", name: "Wiki", repair: "image", healthy: true, message: null }],
    differences: [],
    ended: null,
    ...over,
  };
}

type Route = (init?: RequestInit) => { status: number; body: unknown };
let routes: Record<string, Route>;
const calls: { key: string; body: unknown }[] = [];

function sent(key: string): unknown {
  return calls.find((c) => c.key === key)?.body;
}

function serve(initial: PanelMoveView) {
  routes["GET /api/admin/panel-move"] = () => ({ status: 200, body: initial });
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  routes = {};
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    const { status, body } = route ? route(init) : { status: 404, body: { error: "Not found" } };
    return { ok: status < 300, status, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
});

const prepareButton = () => screen.getByRole("button", { name: "Prepare the move" }) as HTMLButtonElement;

describe("the prepare view", () => {
  it("holds the button back while jobs run, and says so", async () => {
    serve(view({}, { checks: { jobsRunning: 2, localServers: [], serverMovesPending: 0 } }));
    render(<PanelMovePanel />);
    expect(await screen.findByText("2 running. Wait until they are done.")).toBeTruthy();
    expect(screen.getByTestId("check-jobs").dataset.tone).toBe("fail");
    expect(prepareButton().disabled).toBe(true);
    expect(within(screen.getByTestId("prepare-blocked")).getByText("Jobs are running.")).toBeTruthy();
  });

  it("holds it back while servers run here, points to the nodes page, and lets them travel with the panel", async () => {
    serve(view({}, { checks: { jobsRunning: 0, localServers: [{ id: "s1", name: "lobby", projectKey: "net" }], serverMovesPending: 0 } }));
    routes["POST /api/admin/panel-move/prepare"] = () => ({ status: 200, body: view({}, { prepared: preparedView() }) });
    render(<PanelMovePanel viewer={{ canManageNodes: true, projects: ["net"], servers: [] }} />);

    expect(await screen.findByText("1 on this machine. Choose how they travel.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /lobby/ }).getAttribute("href")).toBe("/projects/net/servers/s1");
    expect(screen.getByRole("link", { name: /Open Nodes/ }).getAttribute("href")).toBe("/admin/nodes");
    expect(prepareButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /Export them with the panel/ }));
    expect(screen.queryByRole("link", { name: /Open Nodes/ })).toBeNull();
    expect(prepareButton().disabled).toBe(false);

    fireEvent.click(prepareButton());
    fireEvent.click(screen.getByRole("button", { name: "Prepare and start maintenance" }));
    await waitFor(() => expect(sent("POST /api/admin/panel-move/prepare")).toBeTruthy());
    expect((sent("POST /api/admin/panel-move/prepare") as { servers: string }).servers).toBe("include-local");
  });

  it("links neither the nodes page nor a server's page for a viewer who may not open them", async () => {
    serve(
      view({}, {
        checks: {
          jobsRunning: 0,
          localServers: [
            { id: "s1", name: "lobby", projectKey: "net" },
            { id: "s2", name: "creative", projectKey: "build" },
          ],
          serverMovesPending: 0,
        },
      }),
    );
    // admin.system without nodes.manage, a member of "build" only.
    render(<PanelMovePanel viewer={{ canManageNodes: false, projects: ["build"], servers: [] }} />);

    expect(await screen.findByText("Move these servers to a node first, or export them with the panel.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Open Nodes/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /lobby/ })).toBeNull();
    expect(screen.getByText("lobby")).toBeTruthy();
    expect(screen.getByRole("link", { name: /creative/ }).getAttribute("href")).toBe("/projects/build/servers/s2");
    expect(document.querySelector('a[href="/admin/nodes"]')).toBeNull();
  });

  it("links a server the viewer was given on its own, outside its projects (#113 review)", async () => {
    serve(
      view({}, {
        checks: {
          jobsRunning: 0,
          localServers: [
            { id: "s1", name: "lobby", projectKey: "net" },
            { id: "s2", name: "creative", projectKey: "build" },
          ],
          serverMovesPending: 0,
        },
      }),
    );
    render(<PanelMovePanel viewer={{ canManageNodes: false, projects: [], servers: ["s1"] }} />);

    expect((await screen.findByRole("link", { name: /lobby/ })).getAttribute("href")).toBe("/projects/net/servers/s1");
    expect(screen.queryByRole("link", { name: /creative/ })).toBeNull();
    expect(screen.getByText("creative")).toBeTruthy();
  });

  it("links nothing it was not told the viewer may open", async () => {
    serve(view({}, { checks: { jobsRunning: 0, localServers: [{ id: "s1", name: "lobby", projectKey: "net" }], serverMovesPending: 0 } }));
    render(<PanelMovePanel />);
    expect(await screen.findByText("lobby")).toBeTruthy();
    expect(document.querySelectorAll("a")).toHaveLength(0);
  });

  it("holds it back while server moves wait for confirmation", async () => {
    serve(view({}, { checks: { jobsRunning: 0, localServers: [], serverMovesPending: 1 } }));
    render(<PanelMovePanel />);
    expect(await screen.findByText("1 waiting. Confirm or cancel them first.")).toBeTruthy();
    expect(prepareButton().disabled).toBe(true);
  });

  it("takes server moves this panel cannot count as not known, not as a failure", async () => {
    serve(view({}, { checks: { jobsRunning: 0, localServers: [], serverMovesPending: null } }));
    render(<PanelMovePanel />);
    expect(await screen.findByText("Not known on this panel.")).toBeTruthy();
    expect(screen.getByTestId("check-server-moves").dataset.tone).toBe("unknown");
    expect(prepareButton().disabled).toBe(false);
  });

  it("lists what travels: uploads, archives, the backup files with a missing one marked, the leftover folders", async () => {
    serve(view());
    render(<PanelMovePanel />);
    expect((await screen.findByTestId("travels-uploads")).textContent).toBe("Files: 3 · 2 MB");
    expect(screen.getByTestId("travels-imports").textContent).toBe("Files: 1 · 512 MB");
    const backups = screen.getAllByTestId("local-backup");
    expect(within(backups[0]).getByText("survival")).toBeTruthy();
    expect(within(backups[0]).getByText("5 MB")).toBeTruthy();
    expect(within(backups[1]).getByText("Deleted server")).toBeTruthy();
    expect(within(backups[1]).getByText("File missing")).toBeTruthy();
    const leftovers = screen.getAllByTestId("leftover");
    expect(within(leftovers[0]).getByText("3 MB")).toBeTruthy();
    expect(within(leftovers[1]).getByText("size unknown")).toBeTruthy();
  });

  it("shows each module with its data", async () => {
    serve(view());
    render(<PanelMovePanel />);
    const mod = await screen.findByTestId("move-module");
    expect(within(mod).getByText("Wiki")).toBeTruthy();
    expect(within(mod).getByText("Built here: its image travels in the bundle.")).toBeTruthy();
    expect(within(mod).getByText("Volumes: aethera-mod-wiki-data")).toBeTruthy();
    expect(within(mod).getByText("Own database: aethera_mod_wiki")).toBeTruthy();
  });

  it("says the address travels with the tunnel token when it stays", async () => {
    serve(view());
    render(<PanelMovePanel />);
    expect(await screen.findByText(/travels with the tunnel token in \.env/)).toBeTruthy();
  });

  it("sends the leftover switches and the new address, only after asking", async () => {
    serve(view());
    routes["POST /api/admin/panel-move/prepare"] = () => ({
      status: 200,
      body: view({ maintenance: { since: "2026-12-06T10:00:00.000Z", reason: "move" } }, { prepared: preparedView() }),
    });
    render(<PanelMovePanel />);

    const travels = await screen.findByRole("switch", { name: "old-server-1: Travels" });
    expect(travels.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(travels);
    expect(travels.getAttribute("aria-checked")).toBe("false");
    expect(within(screen.getAllByTestId("leftover")[0]).getByText("Stays behind")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /The address changes/ }));
    expect(screen.getByText(/signed with the panel's key/)).toBeTruthy();
    expect(screen.getByText("Offline now, so not reached: hamburg")).toBeTruthy();
    expect(prepareButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("New address"), { target: { value: "http://new.example.com" } });
    expect(screen.getByText("Enter an https address.")).toBeTruthy();
    expect(prepareButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("New address"), { target: { value: " https://new.example.com " } });
    expect(prepareButton().disabled).toBe(false);

    fireEvent.click(prepareButton());
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/The panel goes into maintenance\. Nothing can be changed until the move ends/)).toBeTruthy();
    expect(calls.map((c) => c.key)).not.toContain("POST /api/admin/panel-move/prepare");

    fireEvent.click(within(dialog).getByRole("button", { name: "Prepare and start maintenance" }));
    await waitFor(() => expect(sent("POST /api/admin/panel-move/prepare")).toBeTruthy());
    expect(sent("POST /api/admin/panel-move/prepare")).toEqual({
      address: { mode: "new", url: "https://new.example.com" },
      servers: "nodes",
      leftovers: [
        { name: "old-server-1", travels: false },
        { name: "moved-aside", travels: true },
      ],
    });
    expect(await screen.findByText("The move is prepared")).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("The move is prepared. The panel is in maintenance.");
  });

  it("sends the address as it is when it stays", async () => {
    serve(view({}, { leftovers: [] }));
    routes["POST /api/admin/panel-move/prepare"] = () => ({ status: 200, body: view({}, { prepared: preparedView() }) });
    render(<PanelMovePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Prepare the move" }));
    fireEvent.click(screen.getByRole("button", { name: "Prepare and start maintenance" }));
    await waitFor(() =>
      expect(sent("POST /api/admin/panel-move/prepare")).toEqual({ address: { mode: "same" }, servers: "nodes", leftovers: [] }),
    );
  });

  it("does not let a look that began before the prepare put the form back", async () => {
    serve(view());
    routes["POST /api/admin/panel-move/prepare"] = () => {
      const after = view({}, { prepared: preparedView() });
      serve(after);
      return { status: 200, body: after };
    };
    // From now on every look at the page is answered as the panel was then, but arrives only when let go.
    const held: (() => void)[] = [];
    const plain = globalThis.fetch;
    render(<PanelMovePanel pollMs={20} />);
    await screen.findByRole("button", { name: "Prepare the move" });
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "GET") return plain(input, init);
      const answer = plain(input, init);
      return new Promise<Response>((resolve) => held.push(() => void answer.then(resolve)));
    }) as unknown as typeof fetch;
    await waitFor(() => expect(held.length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole("button", { name: "Prepare the move" }));
    const before = [...held];
    fireEvent.click(screen.getByRole("button", { name: "Prepare and start maintenance" }));
    expect(await screen.findByText("The move is prepared")).toBeTruthy();

    // The answers to the looks that began before (no move prepared) arrive late: they are out of date.
    await act(async () => {
      before.forEach((release) => release());
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getByText("The move is prepared")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Prepare the move" })).toBeNull();
  });

  it("shows the API's error in a toast", async () => {
    serve(view());
    routes["POST /api/admin/panel-move/prepare"] = () => ({ status: 409, body: { error: "A backup job started meanwhile.", code: "BUSY" } });
    render(<PanelMovePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Prepare the move" }));
    fireEvent.click(screen.getByRole("button", { name: "Prepare and start maintenance" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A backup job started meanwhile."));
    expect(screen.queryByText("The move is prepared")).toBeNull();
  });

  it("says why the page could not be loaded", async () => {
    routes["GET /api/admin/panel-move"] = () => ({ status: 403, body: { error: "Forbidden" } });
    render(<PanelMovePanel />);
    expect(within(await screen.findByTestId("load-failed")).getByText("Forbidden")).toBeTruthy();
  });
});

describe("a prepared move", () => {
  it("shows when and by whom, the commands to run, and the nodes the new address did not reach", async () => {
    serve(
      view(
        { maintenance: { since: "2026-12-06T10:00:00.000Z", reason: "move" } },
        { prepared: preparedView({ servers: "include-local" }), pointCommand: POINT },
      ),
    );
    render(<PanelMovePanel />);

    expect(await screen.findByText("The move is prepared")).toBeTruthy();
    expect(screen.getByText(/^Prepared on .+ by admin\.$/)).toBeTruthy();
    expect(screen.getByText("New address: https://new.example.com")).toBeTruthy();
    expect(screen.getByText("Stay behind: old-server-1")).toBeTruthy();
    expect(screen.getByTestId("announced-taken").textContent).toBe("Took it: berlin");
    expect(within(screen.getByTestId("announced-not-reached")).getByText("Not reached: hamburg")).toBeTruthy();
    expect(screen.getByTestId("point-command").textContent).toBe(POINT);
    expect(screen.getByTestId("export-command").textContent).toBe(`${EXPORT} --include-local-servers`);
    expect(screen.getByTestId("restore-command").textContent).toBe(RESTORE);
    expect(screen.getByText(/stops the panel and asks for a passphrase/)).toBeTruthy();
    // The form is gone: nothing more to choose.
    expect(screen.queryByRole("button", { name: "Prepare the move" })).toBeNull();
  });

  it("leaves the export command as it is when every server is on a node", async () => {
    serve(view({}, { prepared: preparedView({ servers: "nodes" }) }));
    render(<PanelMovePanel />);
    expect((await screen.findByTestId("export-command")).textContent).toBe(EXPORT);
  });

  it("announces again to the nodes not reached", async () => {
    serve(view({}, { prepared: preparedView(), pointCommand: POINT }));
    routes["POST /api/admin/panel-move/announce"] = () => ({
      status: 200,
      body: view({}, { prepared: preparedView({ announced: { taken: ["berlin", "hamburg"], notReached: [] } }), pointCommand: POINT }),
    });
    render(<PanelMovePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Announce again" }));
    expect(await screen.findByText("Every node took it.")).toBeTruthy();
    expect(sent("POST /api/admin/panel-move/announce")).toEqual({});
    expect(screen.queryByRole("button", { name: "Announce again" })).toBeNull();
  });

  it("offers no announcement when the address stays", async () => {
    serve(view({}, { prepared: preparedView({ address: { mode: "same" }, announced: { taken: [], notReached: [] } }) }));
    render(<PanelMovePanel />);
    expect(await screen.findByText(/^The address stays\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Announce again" })).toBeNull();
  });

  it("cancels the move and ends maintenance, after asking", async () => {
    serve(view({ maintenance: { since: "2026-12-06T10:00:00.000Z", reason: "move" } }, { prepared: preparedView() }));
    routes["POST /api/admin/panel-move/end"] = () => ({ status: 200, body: view() });
    render(<PanelMovePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel the move and end maintenance" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/do not restore it/)).toBeTruthy();
    expect(calls.map((c) => c.key)).not.toContain("POST /api/admin/panel-move/end");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel the move" }));
    await waitFor(() => expect(sent("POST /api/admin/panel-move/end")).toEqual({}));
    expect(await screen.findByRole("button", { name: "Prepare the move" })).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("The move is cancelled. Maintenance has ended.");
  });

  it("offers no cancel once the export wrote a bundle, and says to resume on this machine", async () => {
    serve(
      view(
        { maintenance: { since: "2026-12-06T10:00:00.000Z", reason: "move" } },
        { prepared: preparedView({ exportedAt: "2026-12-06T11:00:00.000Z" }) },
      ),
    );
    render(<PanelMovePanel />);
    const note = await screen.findByTestId("exported-no-cancel");
    expect(within(note).getByText(/The bundle is written, so the move cannot be cancelled/)).toBeTruthy();
    expect(within(note).getByTestId("resume-command").textContent).toBe("sudo bash aethera-migrate.sh resume");
    expect(screen.queryByRole("button", { name: "Cancel the move and end maintenance" })).toBeNull();
  });

  it("lets maintenance end after a resume", async () => {
    serve(
      view(
        { maintenance: { since: "2026-12-06T10:00:00.000Z", reason: "resumed" } },
        { prepared: preparedView({ exportedAt: "2026-12-06T11:00:00.000Z" }) },
      ),
    );
    render(<PanelMovePanel />);
    expect(await screen.findByRole("button", { name: "Cancel the move and end maintenance" })).toBeTruthy();
    expect(screen.getByText(/started again after the export/)).toBeTruthy();
    expect(screen.queryByTestId("exported-no-cancel")).toBeNull();
  });
});

describe("the report of a restore", () => {
  it("lists every difference and marks the counts that differ", async () => {
    serve(
      view({
        maintenance: { since: "2026-12-06T12:00:00.000Z", reason: "restored" },
        report: report({
          counts: [
            { what: "users", bundle: 4, now: 4 },
            { what: "servers", bundle: 5, now: 4 },
          ],
          pieces: [{ piece: "backup", files: 3, bytes: 9 * MiB, missing: 1 }],
          runners: [
            { id: "n1", name: "berlin", online: true },
            { id: "n2", name: "hamburg", online: false },
          ],
          modules: [{ moduleId: "wiki", name: "Wiki", repair: "rebuilt", healthy: true, message: null }],
          differences: [
            { kind: "count", what: "servers", bundle: 5, now: 4 },
            { kind: "piece", piece: "backup", missing: 1 },
            { kind: "backupFile", id: "b2", file: "/srv/backups/gone.tar.gz" },
            { kind: "userFile", id: "u1", name: "map.zip" },
            { kind: "runner", id: "n2", name: "hamburg" },
            { kind: "module", moduleId: "wiki", name: "Wiki", repair: "rebuilt", healthy: true },
          ],
        }),
      }),
    );
    render(<PanelMovePanel />);

    expect(await screen.findByText("Restore report")).toBeTruthy();
    expect(screen.getByText("Generation 3 → 4. Nodes that have seen this generation refuse the old panel.")).toBeTruthy();
    const differences = screen.getAllByTestId("difference").map((d) => d.textContent);
    expect(differences).toEqual([
      "Servers: 5 in the bundle, 4 now",
      "Backup files: 1 not found",
      "Backup file missing: /srv/backups/gone.tar.gz",
      "Uploaded file missing: map.zip",
      "Node not connected: hamburg",
      "Module Wiki: Rebuilt from its repository · Healthy",
    ]);
    const counts = screen.getAllByTestId("report-count");
    expect(counts[0].dataset.mismatch).toBeUndefined();
    expect(counts[1].dataset.mismatch).toBe("true");
    expect(screen.getByTestId("report-piece").dataset.mismatch).toBe("true");
    expect(screen.getByText("Its image was not in the bundle. Its version may have changed.")).toBeTruthy();
    const runners = screen.getAllByTestId("report-runner");
    expect(within(runners[1]).getByText("Offline")).toBeTruthy();
    expect(screen.queryByTestId("no-differences")).toBeNull();
    // Nothing to prepare while the restore is not checked yet.
    expect(screen.queryByRole("button", { name: "Prepare the move" })).toBeNull();
  });

  it("says plainly that there are no differences when all is well", async () => {
    serve(view({ maintenance: { since: "2026-12-06T12:00:00.000Z", reason: "restored" }, report: report() }));
    render(<PanelMovePanel />);
    const none = await screen.findByTestId("no-differences");
    expect(within(none).getByText("No differences")).toBeTruthy();
    expect(screen.queryAllByTestId("difference")).toHaveLength(0);
    expect(screen.getByText("Volume aethera-mod-wiki-data")).toBeTruthy();
  });

  it("says a module's image was not in the bundle when it was pulled again, and shows a module without a container plainly", async () => {
    serve(
      view({
        report: report({
          modules: [
            { moduleId: "discord", name: "Discord", repair: "pulled", healthy: true, message: null },
            { moduleId: "pages", name: "Pages", repair: "none", healthy: true, message: null },
            { moduleId: "wiki", name: "Wiki", repair: "image", healthy: false, stopped: true, message: null },
          ],
          differences: [{ kind: "module", moduleId: "discord", name: "Discord", repair: "pulled", healthy: true }],
        }),
      }),
    );
    render(<PanelMovePanel />);
    const modules = await screen.findAllByTestId("report-module");
    expect(
      within(modules[0]).getByText("Its image was not in the bundle. It was pulled again from its registry; its version may have changed."),
    ).toBeTruthy();
    expect(within(modules[1]).getByText("No container to make again")).toBeTruthy();
    expect(within(modules[2]).getByText("Stopped")).toBeTruthy();
    expect(within(modules[2]).queryByText("Not healthy")).toBeNull();
    expect(screen.getAllByTestId("difference").map((d) => d.textContent)).toEqual([
      "Module Discord: Pulled again from its registry · Healthy",
    ]);
  });

  it("tells the owner what to do with the old machine and the tunnel token", async () => {
    serve(view({ maintenance: { since: "2026-12-06T12:00:00.000Z", reason: "restored" }, report: report() }));
    render(<PanelMovePanel />);
    const note = await screen.findByTestId("after-move");
    expect(within(note).getByText(/Wipe the old machine's data, or keep it switched off/)).toBeTruthy();
    expect(within(note).getByText(/Cloudflare tunnel.*the bundle holds its token/)).toBeTruthy();
    expect(within(note).getByText(/Delete the bundle, or keep it offline/)).toBeTruthy();
  });

  it("notes that the panel's own host is off when a node runs on this machine", async () => {
    serve(view({ report: report({ localHostOff: true }) }));
    render(<PanelMovePanel />);
    expect(within(await screen.findByTestId("local-host-off")).getByText(/own host is switched off/)).toBeTruthy();
  });

  it("ends maintenance after asking, then shows when it ended", async () => {
    serve(view({ maintenance: { since: "2026-12-06T12:00:00.000Z", reason: "restored" }, report: report() }));
    routes["POST /api/admin/panel-move/end"] = () => ({
      status: 200,
      body: view({ maintenance: null, report: report({ ended: { at: "2026-12-06T13:00:00.000Z", byName: "admin" } }) }),
    });
    render(<PanelMovePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "End maintenance" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Things can be changed again. Check the report first.")).toBeTruthy();
    expect(calls.map((c) => c.key)).not.toContain("POST /api/admin/panel-move/end");
    fireEvent.click(within(dialog).getByRole("button", { name: "End maintenance" }));

    const ended = await screen.findByTestId("report-ended");
    expect(ended.textContent).toMatch(/^Maintenance ended on .+ by admin\.$/);
    expect(sent("POST /api/admin/panel-move/end")).toEqual({});
    expect(screen.queryByRole("button", { name: "End maintenance" })).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Maintenance has ended.");
    // Once it ended, the panel can be moved again from here.
    expect(screen.getByText("Move this panel again")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Prepare the move" })).toBeTruthy();
  });

  it("shows the API's error when maintenance cannot be ended", async () => {
    serve(view({ report: report() }));
    routes["POST /api/admin/panel-move/end"] = () => ({ status: 500, body: { error: "The database is not reachable." } });
    render(<PanelMovePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "End maintenance" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "End maintenance" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The database is not reachable."));
    expect(screen.queryByTestId("report-ended")).toBeNull();
  });
});
