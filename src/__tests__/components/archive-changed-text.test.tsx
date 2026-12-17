// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { ARCHIVE_CHANGED, ARCHIVE_CHANGED_CODE } from "@/lib/utils/backup-checksum";

// A backup archive that is not the one that was made: the panel says so in
// English (a job's error, a refusal), the pages in the user's language.

const i18n = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock("@/context/locale-context", async () => {
  const real = await vi.importActual<typeof import("@/lib/i18n/index")>("@/lib/i18n/index");
  i18n.t = real.buildT(real.getTranslations("de"));
  return { useLocale: () => ({ locale: "de", t: i18n.t, setLocale: vi.fn(), isPending: false }) };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
}));
vi.mock("@/components/backups/import-backup-dialog", () => ({ ImportBackupDialog: () => null }));

import { RestoreBackupDialog } from "@/components/backups/restore-backup-dialog";
import { jobPolling, restoreInToast } from "@/components/backups/follow-job";
import { ServerBackupsTab } from "@/components/servers/ServerBackupsTab";
import { AllBackupsList } from "@/components/backups/all-backups-list";

const GERMAN = "Das Backup-Archiv ist nicht das, das erstellt wurde: seine Prüfsumme weicht ab";
const USER = "65f00000000000000000aaaa";

const backup = {
  _id: "b1",
  serverId: "s1",
  serverName: "Survival",
  name: "b1",
  filename: "b1.tar.gz",
  size: 2048,
  components: ["world"],
  status: "completed",
  strategy: "sync",
  createdAt: "2026-11-01T10:00:00.000Z",
  createdBy: USER,
  node: null,
};

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/restore-to/") && init?.method === "POST") {
    return Response.json({ jobId: "j1", status: "pending" }, { status: 202 });
  }
  if (url === "/api/jobs/j1") return Response.json({ status: "error", progress: 0, error: ARCHIVE_CHANGED });
  if (url === "/api/backups/b1/share") {
    return Response.json({ error: ARCHIVE_CHANGED, code: ARCHIVE_CHANGED_CODE }, { status: 409 });
  }
  if (url === "/api/backups/capabilities") return Response.json({ async: false, sharing: true });
  if (url.endsWith("/backups")) return Response.json([backup]);
  return new Response(null, { status: 404 });
});

beforeEach(() => {
  jobPolling.everyMs = 5;
  fetchMock.mockClear();
  for (const fn of Object.values(toast)) fn.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("an archive that is not the one that was made", () => {
  it("is the German text of the key the pages use", () => {
    expect(i18n.t("servers.backups.archiveChanged")).toBe(GERMAN);
  });

  it("is said in the user's language when a restore in the dialog failed for it", async () => {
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

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GERMAN));
    expect(screen.getByText(GERMAN)).toBeTruthy();
  });

  it("is said in the user's language when a restore a wizard started failed for it", async () => {
    const restored = await restoreInToast("b1", "s1", ["world"], {
      restoring: () => "restoring",
      restored: "restored",
      failed: "failed",
      unknown: "unknown",
      archiveChanged: GERMAN,
    });

    expect(restored).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(`failed: ${GERMAN}`, expect.anything());
  });

  it("is said in the user's language when sharing from a server's backups failed for it", async () => {
    render(<ServerBackupsTab serverId="s1" serverName="Survival" />);
    const [row] = await screen.findAllByTestId("backup-row");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/backups/capabilities"));

    fireEvent.click(within(row).getByRole("button", { name: i18n.t("servers.backups.shareTitle") }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GERMAN));
  });

  it("is said in the user's language when sharing from the library failed for it", async () => {
    render(<AllBackupsList backups={[backup] as never} currentUserId={USER} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/backups/capabilities"));
    const row = screen.getByTestId("backup-row");

    await waitFor(() =>
      expect(within(row).getByRole("button", { name: i18n.t("servers.backups.shareTooltip") })).toBeTruthy(),
    );
    fireEvent.click(within(row).getByRole("button", { name: i18n.t("servers.backups.shareTooltip") }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GERMAN));
  });
});
