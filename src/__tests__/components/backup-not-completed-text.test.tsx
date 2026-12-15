// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

// A restore of a backup that was not completed is refused by the panel in
// English; the pages say it in the user's language.

const ENGLISH = "The backup was not completed, so its archive may be partial: it is not restored";

const i18n = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock("@/context/locale-context", async () => {
  const real = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  i18n.t = real.buildT(real.getTranslations("de"));
  return { useLocale: () => ({ locale: "de", t: i18n.t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { RestoreBackupDialog } from "@/components/backups/restore-backup-dialog";
import { restoreInToast } from "@/components/backups/follow-job";

let refusal = { error: ENGLISH, code: "BACKUP_NOT_COMPLETED" };
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input).includes("/restore-to/") && init?.method === "POST") {
    return Response.json(refusal, { status: 409 });
  }
  return new Response(null, { status: 404 });
});

beforeEach(() => {
  refusal = { error: ENGLISH, code: "BACKUP_NOT_COMPLETED" };
  fetchMock.mockClear();
  for (const fn of Object.values(toast)) fn.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a refused restore of a backup that was moved at every try", () => {
  const german = () => i18n.t("servers.backups.backupMoved");
  beforeEach(() => {
    refusal = { error: "The backup was moved; try again", code: "BACKUP_MOVED" };
  });

  it("is said in the user's language, with what to do, in the restore dialog", async () => {
    expect(german()).toMatch(/noch einmal/);
    render(
      <RestoreBackupDialog
        open
        onOpenChange={vi.fn()}
        backupId="b1"
        backupName="b1.tar.gz"
        serverId="s1"
        serverName="Survival"
        availableComponents={["world"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: i18n.t("backupDialogs.restore.restoreAll") }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(german()));
  });

  it("is said so when a wizard's restore was refused", async () => {
    const said = { restoring: () => "restoring", restored: "restored", failed: "failed", unknown: "unknown", moved: german() };
    expect(await restoreInToast("b1", "s1", ["world"], said as never)).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(`failed: ${german()}`, expect.anything());
  });
});

describe("a refused restore of a backup that was not completed", () => {
  const german = () => i18n.t("servers.backups.notCompleted");

  it("has a German text of its own", () => {
    expect(german()).not.toBe("servers.backups.notCompleted");
    expect(german()).not.toBe(ENGLISH);
  });

  it("is said in the user's language in the restore dialog", async () => {
    render(
      <RestoreBackupDialog
        open
        onOpenChange={vi.fn()}
        backupId="b1"
        backupName="b1.tar.gz"
        serverId="s1"
        serverName="Survival"
        availableComponents={["world"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: i18n.t("backupDialogs.restore.restoreAll") }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(german()));
    expect(screen.getByText(german())).toBeTruthy();
  });

  it("is said in the user's language when a wizard's restore was refused", async () => {
    const restored = await restoreInToast("b1", "s1", ["world"], {
      restoring: () => "restoring",
      restored: "restored",
      failed: "failed",
      unknown: "unknown",
      notCompleted: german(),
    } as never);

    expect(restored).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(`failed: ${german()}`, expect.anything());
  });
});
