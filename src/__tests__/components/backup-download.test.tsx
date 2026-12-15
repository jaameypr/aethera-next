// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildT } from "@/lib/i18n/index";
import { de } from "@/lib/i18n/locales/de";
import { ARCHIVE_CHANGED } from "@/lib/utils/backup-checksum";

// A download whose archive turns out not to be the one that was made breaks
// off before its end. The browser shows that as failed, the page saw nothing
// of it: now the page names the download with a ticket, asks the panel how
// it ended, and says so in the user's words when it failed.

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { downloadBackup, downloadFollow } from "@/components/backups/backup-host";

const t = buildT(de);
const TICKET = /^\/api\/backups\/b1\/download\?ticket=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
let clicked: string[];
let asked: string[];
const before = { ...downloadFollow };

/** The panel: the check answers `check`, then each ask for the outcome the next of `outcomes`. */
function panel(check: Response | Error, outcomes: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (url.endsWith("?check=1")) {
        if (check instanceof Error) throw check;
        return check;
      }
      return Response.json(outcomes.length > 1 ? outcomes.shift() : outcomes[0]);
    }),
  );
}

beforeEach(() => {
  for (const fn of Object.values(toast)) fn.mockClear();
  clicked = [];
  asked = [];
  downloadFollow.firstMs = 1;
  downloadFollow.maxMs = 1;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.getAttribute("href") ?? "");
  });
});

afterEach(() => {
  Object.assign(downloadFollow, before);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a backup's download", () => {
  it("that breaks off because its archive is not the one that was made is said to have failed, in the user's language", async () => {
    panel(Response.json({ ok: true }), [{ state: "running" }, { state: "failed", error: ARCHIVE_CHANGED }]);

    await downloadBackup("b1", "b1.tar.gz", t);

    expect(clicked).toHaveLength(1);
    const ticket = TICKET.exec(clicked[0])?.[1];
    expect(ticket).toBeDefined();
    expect(asked).toContain(`/api/backups/b1/download?outcome=${ticket}`);
    expect(toast.error).toHaveBeenCalledWith(
      "Der Download des Backups ist fehlgeschlagen: Das Backup-Archiv ist nicht das, das erstellt wurde: seine Prüfsumme weicht ab. " +
        "Die Datei, die dein Browser gespeichert hat, ist unvollständig; lösche sie.",
      expect.anything(),
    );
  });

  it("that broke off for another reason is said to have failed too", async () => {
    panel(Response.json({ ok: true }), [{ state: "failed", error: null }]);

    await downloadBackup("b1", "b1.tar.gz", t);

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Er brach vor seinem Ende ab"), expect.anything());
  });

  it("that ended well says nothing more", async () => {
    panel(Response.json({ ok: true }), [{ state: "running" }, { state: "done" }]);

    await downloadBackup("b1", "b1.tar.gz", t);

    expect(clicked).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("is let go when the panel does not know it (cancelled, or never started)", async () => {
    panel(Response.json({ ok: true }), [{ state: "unknown" }]);

    await downloadBackup("b1", "b1.tar.gz", t);

    expect(asked.filter((url) => url.includes("?outcome="))).toHaveLength(5);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("does not start when the panel refuses it, and says why in the user's language", async () => {
    panel(Response.json({ error: ARCHIVE_CHANGED }, { status: 409 }), []);

    await downloadBackup("b1", "b1.tar.gz", t);

    expect(clicked).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith("Das Backup-Archiv ist nicht das, das erstellt wurde: seine Prüfsumme weicht ab");
  });

  it("does not start when the panel cannot be asked", async () => {
    panel(new TypeError("Failed to fetch"), []);

    await downloadBackup("b1", "b1.tar.gz", t);

    expect(clicked).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(t("servers.backups.downloadFailed"));
  });
});
