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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  motion: new Proxy({}, { get: () => ({ children }: { children: ReactNode }) => <div>{children}</div> }),
}));
vi.mock("@/components/backups/backup-selector", () => ({ BackupSelector: () => null }));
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
