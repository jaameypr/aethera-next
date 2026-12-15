import { describe, it, expect } from "vitest";
import { buildT, getTranslations } from "@/lib/i18n/index";
import { backupReason } from "@/components/backups/backup-reason";
import { SHARE_RUNNING } from "@/lib/utils/backup-share";

// A share refused because one of the same backup runs is said in the user's
// language, as the backups pages say the panel's other refusals.

describe("a share refused while another share of the backup runs", () => {
  it.each(["en", "de"] as const)("is said in %s", (locale) => {
    const t = buildT(getTranslations(locale));
    const said = backupReason(SHARE_RUNNING, t);
    expect(said).toBe(t("servers.backups.shareRunning"));
    expect(said).not.toBe("servers.backups.shareRunning");
    if (locale === "de") expect(said).not.toBe(SHARE_RUNNING);
  });
});
