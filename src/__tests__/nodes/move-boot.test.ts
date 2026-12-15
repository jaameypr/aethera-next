import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// At the panel's start (instrumentation.ts) the moves are watched: settled
// now, and again each time a node connects. Ending the runs of "empty this
// host" that the last process left under way may take long; the watching of
// the moves, and with it the hook for a node that connects, must not wait for
// it.
//
// The port probes a check left on the machine when the last process stopped
// in the middle of one are removed at the start too, without waiting for it;
// so are the checksums of the backups that have none worked out.

const boot = vi.hoisted(() => ({
  watchMoves: (() => {}) as () => void,
  settleRuns: (() => Promise.resolve()) as () => Promise<void>,
  removeLeftoverProbes: (() => Promise.resolve(0)) as () => Promise<number>,
  keepMissingChecksums: (() => Promise.resolve()) as () => Promise<void>,
}));

vi.mock("@/lib/db/seed", () => ({ seed: async () => {} }));
vi.mock("@/lib/services/maintenance", () => ({ loadMaintenance: async () => {} }));
vi.mock("@/lib/services/panel-move.service", () => ({
  forgetOldContainers: async () => false,
  remakeModules: async () => {},
  startPanelMoveAnnouncer: () => {},
}));
vi.mock("@/lib/workers/backup-runner", () => ({ resetStuckJobs: async () => {} }));
vi.mock("@/lib/services/backup.service", () => ({ reportBackupsOutsideFolder: async () => {} }));
vi.mock("@/lib/services/staged-uploads", () => ({ scheduleStagedUploadSweep: () => {} }));
vi.mock("@/lib/services/ended-jobs", () => ({ scheduleEndedJobSweep: () => {} }));
vi.mock("@/lib/services/server-folders.service", () => ({ reportSharedServerFolders: async () => {} }));
vi.mock("@/lib/docker/event-listener", () => ({ startEventListener: async () => {} }));
vi.mock("@/lib/services/scheduled-restart.service", () => ({ armScheduledRestarts: async () => {} }));
vi.mock("@/lib/docker/boot-start", () => ({ startServersAfterHostBoot: async () => {} }));
vi.mock("@/lib/services/app-version.service", () => ({
  getUpdateStatus: async () => ({ updateAvailable: false, current: "test", latest: "test", channel: "stable" }),
}));
vi.mock("@/lib/services/host-empty.service", () => ({ settleRuns: () => boot.settleRuns() }));
vi.mock("@/lib/services/server-move.service", () => ({ watchMoves: () => boot.watchMoves() }));
vi.mock("@/lib/services/port-reservations", () => ({ assignPortKeys: async () => ({ assigned: 0, shared: [], indexed: true }) }));
vi.mock("@/lib/services/backup-strategy.service", () => ({ keepMissingChecksums: () => boot.keepMissingChecksums() }));
vi.mock("@/lib/hosts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hosts")>()),
  removeLeftoverProbes: () => boot.removeLeftoverProbes(),
}));

const runtime = process.env.NEXT_RUNTIME;

beforeEach(() => {
  process.env.NEXT_RUNTIME = "nodejs";
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  if (runtime === undefined) delete process.env.NEXT_RUNTIME;
  else process.env.NEXT_RUNTIME = runtime;
  vi.restoreAllMocks();
});

describe("the panel's start", () => {
  it("watches the moves (and so the nodes that connect) while the runs are still being ended", async () => {
    const watched = vi.fn();
    boot.watchMoves = watched;
    // The runs of "empty this host" are not ended for as long as this test runs.
    const settling = vi.fn(() => new Promise<void>(() => {}));
    boot.settleRuns = settling;

    const { register } = await import("@/instrumentation");
    await register();

    await vi.waitFor(() => expect(watched).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    await vi.waitFor(() => expect(settling).toHaveBeenCalledTimes(1), { timeout: 2_000 });
  });

  it("removes the port probes a check left on this machine, and does not wait for Docker to do it", async () => {
    // A Docker that does not answer.
    const removing = vi.fn(() => new Promise<number>(() => {}));
    boot.removeLeftoverProbes = removing;

    const { register } = await import("@/instrumentation");
    await register();

    await vi.waitFor(() => expect(removing).toHaveBeenCalledTimes(1), { timeout: 2_000 });
  });

  it("works out the checksums the backups on this machine lack, and does not wait for it", async () => {
    // Each archive is read whole: that takes as long as the archives are large.
    const working = vi.fn(() => new Promise<void>(() => {}));
    boot.keepMissingChecksums = working;

    const { register } = await import("@/instrumentation");
    await register();

    await vi.waitFor(() => expect(working).toHaveBeenCalledTimes(1), { timeout: 2_000 });
  });
});
