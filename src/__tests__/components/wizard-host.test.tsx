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
  actions.checkPortAction.mockResolvedValue(true);
  actions.createServerAction.mockResolvedValue({ serverId: "s1" });
  actions.initializeBlueprintAction.mockResolvedValue({ serverId: "s1" });
});

afterEach(() => cleanup());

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
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      next();
      fireEvent.click(screen.getByRole("button", { name: "Create Server" }));
      await waitFor(() => expect(actions.createServerAction).toHaveBeenCalledTimes(1));
      expect(actions.createServerAction.mock.calls[0][0].input).toMatchObject({ host: NODE });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/servers/s1/files/world.zip", expect.anything()));
    } finally {
      vi.unstubAllGlobals();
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
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(
      new Response(JSON.stringify({ error: "The upload is too large" }), { status: 413, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["the page's wizard", () => <CreateServerWizard projectKey="proj" />],
    ["the dialog's wizard", () => <BlueprintWizard projectKey="proj" open onOpenChange={vi.fn()} />],
  ])("in %s says so when the panel refused it, not that it was uploaded", async (_where, wizard) => {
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
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/servers/s1/files/world.zip", expect.anything()));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("World upload failed: The upload is too large"));
    expect(toast.success).not.toHaveBeenCalledWith("World uploaded!");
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
