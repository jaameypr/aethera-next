// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import type { ReactNode } from "react";

// The server wizard with more than one host open to the project: the host
// chosen goes with the server, and the port is checked on that host.

vi.mock("@/context/locale-context", async () => {
  const i18n = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  const t = i18n.buildT(i18n.getTranslations("en"));
  return { useLocale: () => ({ locale: "en", t, setLocale: vi.fn(), isPending: false }) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  motion: new Proxy({}, { get: () => ({ children }: { children: ReactNode }) => <div>{children}</div> }),
}));
vi.mock("@/components/backups/backup-selector", () => ({
  BackupSelector: ({ onSelectionChange }: { onSelectionChange: (selection: unknown) => void }) => (
    <button
      type="button"
      data-testid="backup-selector"
      onClick={() =>
        onSelectionChange({ backupId: "b1", backupName: "old", components: ["config"], availableComponents: ["config"] })
      }
    >
      pick backup
    </button>
  ),
}));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const actions = vi.hoisted(() => ({
  listHostsAction: vi.fn(),
  checkPortAction: vi.fn(),
  checkRouteNameAction: vi.fn(),
  createServerAction: vi.fn(),
  initializeBlueprintAction: vi.fn(),
  resolvePackAction: vi.fn(),
}));
vi.mock("@/app/(app)/actions/servers", () => actions);

import { CreateServerWizard } from "@/components/servers/CreateServerWizard";
import { CreateServerWizard as BlueprintWizard } from "@/components/servers/create-server-wizard";

const GB = 2 ** 30;
const NODE = "65f0000000000000000000a1";
const CAP = { memory: { total: 16 * GB, free: 8 * GB }, cores: 4, disk: { data: { total: 100 * GB, free: 40 * GB }, backup: null } };

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  for (const fn of Object.values(actions)) fn.mockReset();
  for (const fn of Object.values(toast)) fn.mockReset();
  actions.listHostsAction.mockResolvedValue([
    { id: "local", name: null, online: true, address: null, capacity: CAP, capacityAt: null },
    { id: NODE, name: "berlin", online: true, address: "mc.example.com", capacity: CAP, capacityAt: null },
  ]);
  actions.checkPortAction.mockResolvedValue({ free: true });
  actions.checkRouteNameAction.mockResolvedValue(true);
  actions.createServerAction.mockResolvedValue({ serverId: "s1" });
  actions.initializeBlueprintAction.mockResolvedValue({ serverId: "s1" });
});

afterEach(() => cleanup());

/** A browser that sends pieces by XHR (answered at once) and a panel that follows the upload job and the restore job. */
function installUploadFakes(opts: { pieceAnswer?: { status: number; body: unknown }; upload?: unknown[]; restore?: unknown[]; failRestorePolls?: number } = {}) {
  const pieces: { url: string; headers: Record<string, string> }[] = [];
  const requests: { url: string; method: string; body?: string }[] = [];
  const uploadStates = [...(opts.upload ?? [{ status: "done", progress: 100, result: { restoreJobId: "r1" } }])];
  const restoreStates = [...(opts.restore ?? [{ status: "done", progress: 100 }])];
  let failing = opts.failRestorePolls ?? 0;
  class FakeXhr {
    timeout = 0;
    status = 0;
    responseText = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    upload = { addEventListener: () => {} };
    private url = "";
    private headers: Record<string, string> = {};
    open(_method: string, url: string) {
      this.url = url;
    }
    setRequestHeader(k: string, v: string) {
      this.headers[k] = v;
    }
    abort() {
      this.onabort?.();
    }
    send(blob: Blob) {
      pieces.push({ url: this.url, headers: this.headers });
      setTimeout(() => {
        this.status = opts.pieceAnswer?.status ?? 200;
        this.responseText = JSON.stringify(opts.pieceAnswer?.body ?? { size: blob.size });
        this.onload?.();
      }, 0);
    }
  }
  const before = (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/finish")) return Response.json({ jobId: "u1" }, { status: 202 });
      if (url === "/api/jobs/u1") return Response.json(uploadStates.length > 1 ? uploadStates.shift() : uploadStates[0]);
      if (url === "/api/jobs/r1" && failing > 0) {
        failing--;
        return new Response(null, { status: 503 });
      }
      if (url === "/api/jobs/r1") return Response.json(restoreStates.length > 1 ? restoreStates.shift() : restoreStates[0]);
      return Response.json({});
    }),
  );
  return {
    pieces,
    requests,
    restore: () => {
      (globalThis as unknown as { XMLHttpRequest?: unknown }).XMLHttpRequest = before;
      vi.unstubAllGlobals();
    },
  };
}

const next = () => fireEvent.click(screen.getByRole("button", { name: /^Next/ }));

describe("the server wizard", () => {
  it("creates the server on the node chosen, checking the port there", async () => {
    render(<CreateServerWizard projectKey="proj" />);
    next();
    fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
    next();
    next();

    const choices = await screen.findAllByTestId("host-choice");
    fireEvent.click(choices[1]);
    await waitFor(() =>
      expect(actions.checkPortAction).toHaveBeenLastCalledWith({ projectKey: "proj", port: 25565, blueprintId: undefined, host: NODE }),
    );
    next();
    next();

    expect(within(document.body).getByText("berlin")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
    expect(actions.createServerAction.mock.calls[0][0]).toMatchObject({ projectKey: "proj", input: { name: "Survival", host: NODE } });
  });

  it("keeps a node chosen for a world to import, and offers a world from a backup there too", async () => {
    render(<CreateServerWizard projectKey="proj" />);
    next();
    fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
    next();
    next();
    const choices = await screen.findAllByTestId("host-choice");
    fireEvent.click(choices[1]);
    next();
    const importWorld = screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;
    expect(importWorld.disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Backup" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/cannot be restored on a node/)).toBeNull();
    fireEvent.click(importWorld);
    expect(screen.getByRole("button", { name: "Import" }).getAttribute("aria-pressed")).toBe("true");
    const input = document.querySelector('input[type="file"][accept=".zip"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["zip"], "world.zip", { type: "application/zip" })] } });
    (await import("@/components/backups/follow-job")).jobPolling.everyMs = 5;
    const upload = installUploadFakes();
    try {
      next();
      fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
      await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
      expect(actions.createServerAction.mock.calls[0][0].input).toMatchObject({ host: NODE });
      await waitFor(() => expect(upload.pieces).toHaveLength(1));
      expect(upload.pieces[0].url).toMatch(/^\/api\/servers\/s1\/uploads\//);
      // The world goes on to its end here; a flow left running would follow its jobs into the next test.
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Server created!"));
    } finally {
      upload.restore();
    }
  });

  it("keeps the node chosen for a server made from a backup, and restores the backup into it", async () => {
    render(<CreateServerWizard projectKey="proj" />);
    next();
    fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
    fireEvent.click(screen.getByTestId("backup-selector"));
    next();
    next();
    const choices = await screen.findAllByTestId("host-choice");
    expect((choices[1] as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/can go only to this machine/)).toBeNull();
    fireEvent.click(choices[1]);
    await waitFor(() => expect(screen.getAllByTestId("host-choice")[1].getAttribute("aria-checked")).toBe("true"));
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      next();
      next();
      fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
      await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
      expect(actions.createServerAction.mock.calls[0][0].input).toMatchObject({ host: NODE });
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/backups/b1/restore-to/s1",
          expect.objectContaining({ method: "POST", body: JSON.stringify({ components: ["config"] }) }),
        ),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends no host for this machine, as before", async () => {
    render(<CreateServerWizard projectKey="proj" />);
    next();
    fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
    next();
    next();
    await screen.findAllByTestId("host-choice");
    next();
    next();
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
    expect(actions.createServerAction.mock.calls[0][0].input).not.toHaveProperty("host");
  });

  it("offers no host to who claims a blueprint, which names its own", async () => {
    render(<BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} blueprintId="65f000000000000000000b01" />);
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) {
        fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
      }
      expect(screen.queryAllByTestId("host-choice")).toEqual([]);
      next();
    }
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.initializeBlueprintAction).toHaveBeenCalledTimes(1));
    expect(actions.initializeBlueprintAction.mock.calls[0][0].input).not.toHaveProperty("host");
    expect(actions.listHostsAction).not.toHaveBeenCalled();
    expect(actions.createServerAction).not.toHaveBeenCalled();
  });
});

describe("claiming a blueprint that names a node", () => {
  it("offers an uploaded modpack file, an imported world and a backup, and shows the node it goes to", async () => {
    render(
      <BlueprintWizard
        projectKey="proj"
        open
        onOpenChange={vi.fn()}
        blueprintId="65f000000000000000000b01"
        blueprintHost={NODE}
        blueprintHostName="berlin"
      />,
    );
    // A modpack file may be uploaded for a server on a node.
    fireEvent.click(screen.getAllByRole("button", { name: /Modrinth/ })[0]);
    const pack = document.querySelector('input[type="file"][accept=".mrpack"]') as HTMLInputElement;
    expect(pack.disabled).toBe(false);
    expect(screen.queryByText(/can go only to this machine/)).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: /Vanilla/ })[0]);

    let sawWorld = false;
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) {
        fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
        expect(screen.queryByText(/can go only to this machine/)).toBeNull();
        expect(screen.getByTestId("backup-selector")).toBeTruthy();
      }
      const importWorld = screen.queryByRole("button", { name: "Import" });
      if (importWorld) {
        sawWorld = true;
        expect((importWorld as HTMLButtonElement).disabled).toBe(false);
        expect((screen.getByRole("button", { name: "Backup" }) as HTMLButtonElement).disabled).toBe(false);
      }
      next();
    }
    expect(sawWorld).toBe(true);
    expect(within(document.body).getByText("berlin")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.initializeBlueprintAction).toHaveBeenCalledTimes(1));
    expect(actions.initializeBlueprintAction.mock.calls[0][0].input).not.toHaveProperty("host");
  });

  it("of this machine offers the backup as before", () => {
    render(<BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} blueprintId="65f000000000000000000b01" />);
    next();
    expect(screen.getByTestId("backup-selector")).toBeTruthy();
  });
});

describe("a world uploaded with the new server", () => {
  let fakes: ReturnType<typeof installUploadFakes>;
  beforeEach(async () => {
    (await import("@/components/backups/follow-job")).jobPolling.everyMs = 5;
  });
  // The wizard goes on after the world and says the server is created. A test
  // ends only then, so no flow reaches into the next test.
  let started = false;
  afterEach(async () => {
    if (started) await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Server created!"));
    started = false;
    fakes?.restore();
  });

  const wizards = [
    ["the page's wizard", () => <CreateServerWizard projectKey="proj" />],
    ["the dialog's wizard", () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} />],
  ] as const;

  function createWithWorld(wizard: () => ReactNode) {
    render(wizard());
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) {
        fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
      }
      const importWorld = screen.queryByRole("button", { name: "Import" });
      if (importWorld) {
        fireEvent.click(importWorld);
        const input = document.querySelector('input[type="file"][accept=".zip"]') as HTMLInputElement;
        fireEvent.change(input, { target: { files: [new File(["zip"], "world.zip", { type: "application/zip" })] } });
      }
      next();
    }
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    started = true;
  }

  it.each(wizards)("in %s goes as pieces of purpose world, then a finish, then its restore job is followed", async (_where, wizard) => {
    fakes = installUploadFakes({
      upload: [
        { status: "running", progress: 45, message: "Converting" },
        { status: "done", progress: 100, result: { restoreJobId: "r1" } },
      ],
      restore: [
        { status: "running", progress: 30, message: "Unpacking" },
        { status: "done", progress: 100 },
      ],
    });
    createWithWorld(wizard);

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("The world is in place!", expect.anything()));
    expect(fakes.pieces).toHaveLength(1);
    expect(fakes.pieces[0].url).toMatch(/^\/api\/servers\/s1\/uploads\/[0-9a-f-]{36}$/);
    expect(fakes.pieces[0].headers["X-Upload-Purpose"]).toBe("world");
    expect(fakes.requests.find((r) => r.url.endsWith("/finish"))).toMatchObject({ method: "POST", body: "{}" });
    expect(fakes.requests.some((r) => r.url === "/api/jobs/r1")).toBe(true);
    expect(fakes.requests.some((r) => r.url.includes("/files/world.zip"))).toBe(false);
    // One toast says it all, in order: converting, then restoring, then done.
    const said = toast.message.mock.calls.map(([text]) => String(text));
    const converting = said.findIndex((text) => /45\s?%/.test(text) && /onvert/.test(text));
    const restoring = said.findIndex((text) => /30\s?%/.test(text));
    expect(converting).toBeGreaterThanOrEqual(0);
    expect(restoring).toBeGreaterThan(converting);
    const ids = new Set(
      [...toast.message.mock.calls, ...toast.success.mock.calls.filter(([text]) => text === "The world is in place!")].map(
        ([, options]) => (options as { id: string }).id,
      ),
    );
    expect(ids.size).toBe(1);
    expect(toast.success).not.toHaveBeenCalledWith("World uploaded!");
    expect(said.some((text) => /from the backup/i.test(text))).toBe(false);
    expect(said.some((text) => /^Uploading the world… \d+\s?%$/.test(text))).toBe(true);
  });

  it.each(wizards)("in %s says so when the server has a world already, not that it was uploaded", async (_where, wizard) => {
    fakes = installUploadFakes({
      pieceAnswer: { status: 400, body: { error: "The server already has a world", code: "SERVER_HAS_WORLD" } },
    });
    createWithWorld(wizard);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "World upload failed: The server already has a world. A world is only put into a server that has none.",
        expect.anything(),
      ),
    );
    expect(toast.success).not.toHaveBeenCalledWith("The world is in place!", expect.anything());
    expect(fakes.requests.some((r) => r.url.endsWith("/finish"))).toBe(false);
  });

  it.each(wizards)("in %s says what is wrong with a zip that holds no world, in the user's words", async (_where, wizard) => {
    fakes = installUploadFakes({
      upload: [{ status: "error", progress: 100, error: "No level.dat found", result: { code: "NO_WORLD" } }],
    });
    createWithWorld(wizard);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "World upload failed: The zip holds no Minecraft world (no level.dat).",
        expect.anything(),
      ),
    );
  });

  it.each(wizards)("in %s says to stop the server for any upload, not only for add-ons", async (_where, wizard) => {
    fakes = installUploadFakes({
      pieceAnswer: { status: 400, body: { error: "The server must be stopped", code: "SERVER_NOT_STOPPED" } },
    });
    createWithWorld(wizard);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("World upload failed: Stop the server before uploading this.", expect.anything()),
    );
  });

  it.each(wizards)("in %s keeps following a restore whose polls fail for a while", async (_where, wizard) => {
    const { worldFollow } = await import("@/components/servers/world-upload");
    const kept = worldFollow.waitMs;
    worldFollow.waitMs = () => 5;
    fakes = installUploadFakes({ failRestorePolls: 7 });
    try {
      createWithWorld(wizard);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("The world is in place!", expect.anything()));
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      worldFollow.waitMs = kept;
    }
  });

  it.each(wizards)("in %s leaves the clearing hint out when the following was given up", async (_where, wizard) => {
    const { worldFollow } = await import("@/components/servers/world-upload");
    const kept = { ...worldFollow };
    worldFollow.waitMs = () => 1;
    worldFollow.giveUpAfter = 3;
    fakes = installUploadFakes({ failRestorePolls: 1000 });
    try {
      createWithWorld(wizard);
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      const said = String(toast.error.mock.calls[0][0]);
      expect(said).toMatch(/^The world could not be put in place: /);
      expect(said).not.toMatch(/clearing/);
    } finally {
      Object.assign(worldFollow, kept);
    }
  });

  it.each(wizards)("in %s says that the world folder may need clearing when the restore failed", async (_where, wizard) => {
    fakes = installUploadFakes({ restore: [{ status: "error", progress: 50, error: "The disk is full." }] });
    createWithWorld(wizard);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringMatching(/^The world could not be put in place: The disk is full\. The server's world folder may need clearing before another upload\.$/),
        expect.anything(),
      ),
    );
  });
});

describe("a backup restored into the new server", () => {
  let states: Record<string, unknown>[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/backups/b1/restore-to/s1" && init?.method === "POST") {
      return Response.json({ jobId: "j1", status: "pending" }, { status: 202 });
    }
    if (url === "/api/jobs/j1") return Response.json(states.length > 1 ? states.shift() : states[0]);
    return Response.json({});
  });
  beforeEach(async () => {
    (await import("@/components/backups/follow-job")).jobPolling.everyMs = 5;
    states = [];
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function createWithBackup(wizard: () => ReactNode) {
    render(wizard());
    let picked = false;
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) {
        fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
      }
      if (!picked && screen.queryByTestId("backup-selector")) {
        fireEvent.click(screen.getByTestId("backup-selector"));
        picked = true;
      }
      next();
    }
    expect(picked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
  }

  const wizards = [
    ["the page's wizard", () => <CreateServerWizard projectKey="proj" />],
    ["the dialog's wizard", () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} />],
  ] as const;

  it.each(wizards)("in %s is said to be restored only when its job is done, with how far it is until then", async (_where, wizard) => {
    states = [
      { status: "running", progress: 40, message: "Unpacking…" },
      { status: "running", progress: 40, message: "Unpacking…" },
      { status: "done", progress: 100, message: "Done" },
    ];
    await createWithBackup(wizard);

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Backup restored!", expect.anything()));
    const progress = toast.message.mock.calls.findIndex(([text]) => /40\s?%/.test(String(text)));
    expect(progress).toBeGreaterThanOrEqual(0);
    const restored = toast.success.mock.calls.findIndex(([text]) => text === "Backup restored!");
    expect(toast.message.mock.invocationCallOrder[progress]).toBeLessThan(toast.success.mock.invocationCallOrder[restored]);
  });

  it.each(wizards)("in %s says why the restore failed, as its job says", async (_where, wizard) => {
    states = [{ status: "error", progress: 50, error: "The node could not be reached during the restore." }];
    await createWithBackup(wizard);

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Backup restore failed: The node could not be reached during the restore.",
        expect.anything(),
      ),
    );
    expect(toast.success).not.toHaveBeenCalledWith("Backup restored!", expect.anything());
  });
});

describe("how players connect", () => {
  const BERLIN = NODE;
  const OLD = "65f0000000000000000000a2";
  const wizards = [
    ["the page's wizard", () => <CreateServerWizard projectKey="proj" />],
    ["the dialog's wizard", () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} />],
  ] as const;

  beforeEach(() => {
    actions.listHostsAction.mockResolvedValue([
      { id: "local", name: null, online: true, address: null, capacity: CAP, capacityAt: null, playersDomain: null, routing: "off" },
      { id: BERLIN, name: "berlin", online: true, address: "mc.example.com", capacity: CAP, capacityAt: null, playersDomain: "node1.mc.test", routing: "on" },
      { id: OLD, name: "old", online: true, address: "old.example.com", capacity: CAP, capacityAt: null, playersDomain: "old.mc.test", routing: "needs-update" },
    ]);
  });

  async function toResources(wizard: () => ReactNode) {
    render(wizard());
    next();
    fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
    next();
    next();
    return await screen.findAllByTestId("host-choice");
  }
  const chooseHost = async (choices: HTMLElement[], index: number) => {
    fireEvent.click(choices[index]);
    await waitFor(() => expect(screen.getAllByTestId("host-choice")[index].getAttribute("aria-checked")).toBe("true"));
  };
  const portField = () => document.getElementById("w-port");

  it.each(wizards)("in %s preselects by name on a host with a domain, previews survival.node1.mc.test, and creates without a port check", async (_where, wizard) => {
    const choices = await toResources(wizard);
    await chooseHost(choices, 1);

    expect(screen.getByText("How players connect")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /By name/ }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Name in the address") as HTMLInputElement).value).toBe("survival");
    expect(screen.getByText("Players connect to survival.node1.mc.test")).toBeTruthy();
    expect(portField()).toBeNull();

    // Typing the name changes the preview, and the name is checked on this host.
    fireEvent.change(screen.getByLabelText("Name in the address"), { target: { value: "Lobby" } });
    expect(screen.getByText("Players connect to lobby.node1.mc.test")).toBeTruthy();
    await waitFor(() =>
      expect(actions.checkRouteNameAction).toHaveBeenLastCalledWith({ projectKey: "proj", name: "Lobby", host: BERLIN }),
    );
    await new Promise((r) => setTimeout(r, 600));
    expect(actions.checkPortAction).not.toHaveBeenCalledWith(expect.objectContaining({ host: BERLIN }));

    next();
    next();
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
    expect(actions.createServerAction.mock.calls[0][0].input).toMatchObject({ host: BERLIN, route: { name: "lobby" } });
  });

  it.each(wizards)("in %s says the name is taken on this host", async (_where, wizard) => {
    actions.checkRouteNameAction.mockResolvedValue(false);
    const choices = await toResources(wizard);
    await chooseHost(choices, 1);
    expect(await screen.findByText("This name is taken on this host.")).toBeTruthy();
  });

  it.each(wizards)("in %s does not go on while the name is taken, and goes on once it is free", async (_where, wizard) => {
    actions.checkRouteNameAction.mockResolvedValue(false);
    const choices = await toResources(wizard);
    await chooseHost(choices, 1);
    await screen.findByText("This name is taken on this host.");
    next();
    // Still on the step with the name.
    expect(screen.getByLabelText("Name in the address")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create Server" })).toBeNull();

    actions.checkRouteNameAction.mockResolvedValue(true);
    fireEvent.change(screen.getByLabelText("Name in the address"), { target: { value: "lobby" } });
    await waitFor(() => expect(screen.queryByText("This name is taken on this host.")).toBeNull(), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 700));
    next();
    expect(screen.queryByLabelText("Name in the address")).toBeNull();
  });

  const REFUSALS: [string, string][] = [
    ["ROUTE_NAME_TAKEN", "Another server of this host has that name."],
    ["ROUTE_NAME_INVALID", "A name is 1 to 63 letters, digits or dashes."],
    ["ROUTES_FULL", "This host already routes 1000 servers by name; it takes no more."],
    ["ROUTE_CONTAINER_NAME", "too long to be reached by name"],
    ["ROUTING_OFF", "no players' domain, or its runner needs an update"],
    ["ROUTING_NEEDS_UPDATE", "Routing needs a newer runner on this host."],
  ];
  for (const [code, text] of REFUSALS) {
    it.each(wizards)(`in %s shows ${code} in the user's words when the create is refused`, async (_where, wizard) => {
      actions.createServerAction.mockResolvedValue({ refusal: code });
      const choices = await toResources(wizard);
      await chooseHost(choices, 1);
      next();
      next();
      fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(toast.error.mock.calls.at(-1)?.[0]).toContain(text);
      expect(toast.success).not.toHaveBeenCalledWith("Server created!");
    });
  }

  it.each(wizards)("in %s goes back to an own port when it is chosen, and sends no route", async (_where, wizard) => {
    const choices = await toResources(wizard);
    await chooseHost(choices, 1);
    expect(screen.queryByText("Port 25565 belongs to the router on this host.")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Own port/ }));
    expect(portField()).not.toBeNull();
    expect(screen.getByText("Port 25565 belongs to the router on this host.")).toBeTruthy();
    expect(screen.queryByLabelText("Name in the address")).toBeNull();
    await waitFor(() =>
      expect(actions.checkPortAction).toHaveBeenLastCalledWith({ projectKey: "proj", port: 25565, blueprintId: undefined, host: BERLIN }),
    );
    next();
    next();
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
    expect(actions.createServerAction.mock.calls[0][0].input).not.toHaveProperty("route");
  });

  it.each(wizards)("in %s gives a server on a host without a domain its own port and says why", async (_where, wizard) => {
    await toResources(wizard);
    expect(screen.getByText("This host has no players' domain, so the server gets its own port.")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /By name/ })).toBeNull();
    expect(portField()).not.toBeNull();
    next();
    next();
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
    expect(actions.createServerAction.mock.calls[0][0].input).not.toHaveProperty("route");
  });

  it.each(wizards)("in %s offers own port only on a host whose runner needs an update, and says so", async (_where, wizard) => {
    const choices = await toResources(wizard);
    await chooseHost(choices, 2);
    expect(screen.getByText(/runner of this host must be updated/)).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /By name/ })).toBeNull();
    expect(portField()).not.toBeNull();
  });

  it("never offers by name to who claims a blueprint", async () => {
    render(<BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} blueprintId="65f000000000000000000b01" blueprintHost={BERLIN} blueprintHostName="berlin" />);
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
      expect(screen.queryByText("How players connect")).toBeNull();
      expect(screen.queryByRole("radio", { name: /By name/ })).toBeNull();
      next();
    }
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(actions.initializeBlueprintAction).toHaveBeenCalledTimes(1));
    expect(actions.initializeBlueprintAction.mock.calls[0][0].input).not.toHaveProperty("route");
  });
});

describe("the wizard's check of the ports", () => {
  const wizards = [
    ["the page's wizard", () => <CreateServerWizard projectKey="proj" />],
    ["the dialog's wizard", () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} />],
  ] as const;

  async function toResources(wizard: () => ReactNode) {
    render(wizard());
    next();
    fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
    next();
    next();
    await screen.findAllByTestId("host-choice");
  }

  it.each(wizards)("in %s names the port in use, whichever port of the server it is", async (_where, wizard) => {
    // The panel checks every port the server would publish and names the first in use.
    actions.checkPortAction.mockResolvedValue({ free: false, port: 25575, protocol: "tcp" });
    await toResources(wizard);

    expect(await screen.findByText("Port 25575 is already in use on this host")).toBeTruthy();
  });

  it.each(wizards)("in %s says when the port in use is one over UDP", async (_where, wizard) => {
    actions.checkPortAction.mockResolvedValue({ free: false, port: 19132, protocol: "udp" });
    await toResources(wizard);

    expect(await screen.findByText("Port 19132/UDP is already in use on this host")).toBeTruthy();
  });

  it.each(wizards)("in %s shows no conflict when every port is free", async (_where, wizard) => {
    await toResources(wizard);

    await waitFor(() => expect(actions.checkPortAction).toHaveBeenCalled());
    expect(screen.queryByText(/is already in use/)).toBeNull();
    expect(screen.queryByText(/already in use/i)).toBeNull();
  });
});

describe("a folder a deleted server left under the new server's name", () => {
  // The host moved it aside and the new server starts empty: the one who
  // creates it is told where the files went, in both wizards and on a claim.
  const ASIDE = ".orphaned-proj-survival-2026-12-15T10-00-00-000Z";
  const wizards = [
    ["the page's wizard", () => <CreateServerWizard projectKey="proj" />, "createServerAction"],
    ["the dialog's wizard", () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} />, "createServerAction"],
    [
      "a claimed blueprint",
      () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} blueprintId="65f000000000000000000b01" />,
      "initializeBlueprintAction",
    ],
  ] as const;

  it.each(wizards)("is named in %s once the server is made", async (_name, wizard, action) => {
    actions[action].mockResolvedValue({ serverId: "s1", folderMovedAside: ASIDE });
    render(wizard());
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) {
        fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
      }
      next();
    }
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Server created!"));
    expect(toast.message).toHaveBeenCalledWith(
      `A folder of a deleted server had this server's name on its host. It was moved aside to "${ASIDE}" and nothing was removed; the new server starts with an empty folder.`,
      expect.objectContaining({ duration: expect.any(Number) }),
    );
  });

  it("is not mentioned when there was none", async () => {
    render(<CreateServerWizard projectKey="proj" />);
    for (let i = 0; i < 6 && !screen.queryByRole("button", { name: "Create Server" }); i++) {
      if (screen.queryByLabelText(/Server name/i)) {
        fireEvent.change(screen.getByLabelText(/Server name/i), { target: { value: "Survival" } });
      }
      next();
    }
    fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Server created!"));
    expect(toast.message).not.toHaveBeenCalled();
  });
});
