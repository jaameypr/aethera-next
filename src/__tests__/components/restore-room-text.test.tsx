// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { RESTORE_NO_ROOM_COW_TEXT, RESTORE_NO_ROOM_TEXT } from "@/host/rules/restore-room";
import { buildT, getTranslations } from "@/lib/i18n";

// A restore the server's disk has not room for: the job says so in English,
// the pages in the user's language ("du" in German).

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
import { backupReason } from "@/components/backups/backup-reason";
import { jobPolling, restoreInToast } from "@/components/backups/follow-job";
import { worldUploadText } from "@/components/servers/world-upload";

const GERMAN =
  "Auf der Festplatte des Servers ist nicht genug Platz frei, um dieses Backup wiederherzustellen. Es wurde nichts wiederhergestellt. Mach etwas Platz frei und versuch es noch einmal.";
const ENGLISH =
  "There is not enough free space on the server's disk to restore this backup. Nothing was restored. Free up some space and try again.";

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/restore-to/") && init?.method === "POST") {
    return Response.json({ jobId: "j1", status: "pending" }, { status: 202 });
  }
  if (url === "/api/jobs/j1") return Response.json({ status: "error", progress: 0, error: RESTORE_NO_ROOM_TEXT });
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

describe("a restore the disk has no room for", () => {
  it("is said in the user's language, in German with du", () => {
    expect(backupReason(RESTORE_NO_ROOM_TEXT, i18n.t)).toBe(GERMAN);
    expect(backupReason(RESTORE_NO_ROOM_TEXT, buildT(getTranslations("en")))).toBe(ENGLISH);
  });

  it("is said in the user's language when a restore in the dialog failed for it", async () => {
    render(
      <RestoreBackupDialog
        open
        onOpenChange={vi.fn()}
        backupId="b1"
        backupName="imported.tar.gz"
        serverId="s1"
        serverName="Survival"
        availableComponents={["world"]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: i18n.t("backupDialogs.restore.restoreAll") }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GERMAN));
  });

  it("is said in the user's language when a restore a wizard started failed for it", async () => {
    const restored = await restoreInToast("b1", "s1", ["world"], {
      restoring: () => "restoring",
      restored: "restored",
      failed: "failed",
      unknown: "unknown",
      noRoom: GERMAN,
    });

    expect(restored).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(`failed: ${GERMAN}`, expect.anything());
  });

  it("is known to the texts of a world upload", () => {
    expect(worldUploadText(i18n.t).noRoom).toBe(GERMAN);
  });

  it("on a disk that copies on write, is said in German with du, of the file system, and what to delete first", () => {
    const said = backupReason(RESTORE_NO_ROOM_COW_TEXT, i18n.t);
    expect(said).toBe(
      "Auf der Festplatte des Servers ist nicht genug Platz frei, um dieses Backup über die vorhandenen Dateien " +
        "wiederherzustellen: Das Dateisystem (Copy-on-Write, etwa btrfs oder XFS) kann den Platz, den die Dateien " +
        "belegen, behalten, während sie überschrieben werden. Es wurde nichts wiederhergestellt. Lösch zuerst die " +
        "Dateien, die das Backup ersetzt (bei einer Welt ihren Ordner), oder mach Platz frei, und versuch es noch einmal.",
    );
    // No formal address anywhere.
    expect(said).not.toMatch(/\b(Ihr|Ihre|Ihren|Sie)\b/);
    expect(worldUploadText(i18n.t).noRoomCow).toBe(said);
  });
});
