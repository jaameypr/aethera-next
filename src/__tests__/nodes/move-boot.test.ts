import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// At the panel's start (instrumentation.ts) the moves are watched: settled
// now, and again each time a node connects. Ending the runs of "empty this
// host" that the last process left under way may take long; the watching of
// the moves, and with it the hook for a node that connects, must not wait for
// it.

const boot = vi.hoisted(() => ({
  watchMoves: (() => {}) as () => void,
  settleRuns: (() => Promise.resolve()) as () => Promise<void>,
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
vi.mock("@/lib/services/server-folders.service", () => ({ reportSharedServerFolders: async () => {} }));
vi.mock("@/lib/docker/event-listener", () => ({ startEventListener: async () => {} }));
vi.mock("@/lib/services/scheduled-restart.service", () => ({ armScheduledRestarts: async () => {} }));
vi.mock("@/lib/docker/boot-start", () => ({ startServersAfterHostBoot: async () => {} }));
vi.mock("@/lib/services/app-version.service", () => ({
  getUpdateStatus: async () => ({ updateAvailable: false, current: "test", latest: "test", channel: "stable" }),
}));
vi.mock("@/lib/services/host-empty.service", () => ({ settleRuns: () => boot.settleRuns() }));
vi.mock("@/lib/services/server-move.service", () => ({ watchMoves: () => boot.watchMoves() }));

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
});
