import { describe, it, expect, vi } from "vitest";

// The commands the move page shows. The restore runs the scripts of the
// panel's own version: install.sh is fetched from that tag, and it fetches
// aethera-migrate.sh from the same tag (AETHERA_REF), not from master.

const version = vi.hoisted(() => ({ now: "1.2.0" }));
vi.mock("@/lib/version", () => ({
  get APP_VERSION() {
    return version.now;
  },
}));

import { exportCommand, restoreCommand } from "@/lib/services/panel-move.service";

const RAW = "https://raw.githubusercontent.com/jaameypr/aethera-next";

describe("the restore command", () => {
  it("fetches install.sh from the panel's version and runs it with that ref", () => {
    version.now = "1.2.0";
    expect(restoreCommand()).toBe(
      `curl -fsSL ${RAW}/v1.2.0/install.sh -o install.sh && sudo AETHERA_REF=v1.2.0 bash install.sh --restore <bundle-file>`,
    );
    expect(exportCommand()).toBe(
      `curl -fsSL ${RAW}/v1.2.0/aethera-migrate.sh -o aethera-migrate.sh && sudo bash aethera-migrate.sh export`,
    );
  });

  it("takes the same ref as the export when the panel has no version tag", () => {
    version.now = "0.0.0";
    expect(restoreCommand()).toBe(
      `curl -fsSL ${RAW}/master/install.sh -o install.sh && sudo AETHERA_REF=master bash install.sh --restore <bundle-file>`,
    );
    expect(exportCommand()).toContain(`${RAW}/master/aethera-migrate.sh`);
  });
});
