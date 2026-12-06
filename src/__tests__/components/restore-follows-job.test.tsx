// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

// A restore is a job: the panel answers 202 when it is queued, not when it
// is done. The restore dialog follows the job and says it is restored only
// when it is, how far it is meanwhile, and why it failed when it did.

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

import { RestoreBackupDialog } from "@/components/backups/restore-backup-dialog";
import { jobPolling } from "@/components/backups/follow-job";

let states: Record<string, unknown>[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === "/api/backups/b1/restore-to/s1" && init?.method === "POST") {
    return Response.json({ jobId: "j1", status: "pending" }, { status: 202 });
  }
  if (url === "/api/jobs/j1") return Response.json(states.length > 1 ? states.shift() : states[0]);
  return new Response(null, { status: 404 });
});

beforeEach(() => {
  jobPolling.everyMs = 5;
  states = [];
  fetchMock.mockClear();
  for (const fn of Object.values(toast)) fn.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function dialog() {
  const done = { restored: vi.fn(), openChange: vi.fn() };
  render(
    <RestoreBackupDialog
      open
      onOpenChange={done.openChange}
      backupId="b1"
      backupName="old.tar.gz"
      serverId="s1"
      serverName="Survival"
      availableComponents={["world"]}
      onRestored={done.restored}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Restore all/ }));
  return done;
}

describe("the restore dialog", () => {
  it("says the backup is restored only when its job is done, and how far it is until then", async () => {
    states = [
      { status: "running", progress: 30, message: "Copying the backup to the server's host…" },
      { status: "running", progress: 30, message: "Copying the backup to the server's host…" },
      { status: "running", progress: 30, message: "Copying the backup to the server's host…" },
      { status: "done", progress: 100, message: "Done" },
    ];
    const done = dialog();

    await screen.findByText(/30\s?%/);
    expect(screen.getByText("Copying the backup to the server's host…")).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
    expect(done.restored).not.toHaveBeenCalled();

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Backup restored"));
    expect(done.restored).toHaveBeenCalled();
    expect(done.openChange).toHaveBeenCalledWith(false);
  });

  it("says why the restore failed, as its job says", async () => {
    states = [{ status: "error", progress: 50, error: "The node could not be reached during the restore." }];
    const done = dialog();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The node could not be reached during the restore."));
    expect(screen.getByText("The node could not be reached during the restore.")).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
    expect(done.restored).not.toHaveBeenCalled();
  });
});
