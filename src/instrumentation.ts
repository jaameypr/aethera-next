export async function register() {
  // Only seed on the Node.js runtime (not edge)
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { seed } = await import("@/lib/db/seed");
      await seed();
    } catch (error) {
      console.error("[instrumentation] Seed failed:", error);
    }

    try {
      const { resetStuckJobs } = await import("@/lib/workers/backup-runner");
      await resetStuckJobs();
    } catch (error) {
      console.error("[instrumentation] resetStuckJobs failed:", error);
    }

    // Backups whose file is not in the backup folder (it was moved): said once.
    try {
      const { reportBackupsOutsideFolder } = await import("@/lib/services/backup.service");
      await reportBackupsOutsideFolder();
    } catch (error) {
      console.error("[instrumentation] reportBackupsOutsideFolder failed:", error);
    }

    // Uploads that never finished: removed after a day, now and daily.
    try {
      const { scheduleStagedUploadSweep } = await import("@/lib/services/staged-uploads");
      scheduleStagedUploadSweep();
    } catch (error) {
      console.error("[instrumentation] scheduleStagedUploadSweep failed:", error);
    }

    // Servers that share a folder name from before the rule against it: said
    // once, changed never.
    try {
      const { reportSharedServerFolders } = await import("@/lib/services/server-folders.service");
      await reportSharedServerFolders();
    } catch (error) {
      console.error("[instrumentation] reportSharedServerFolders failed:", error);
    }

    try {
      const { startEventListener } = await import("@/lib/docker/event-listener");
      await startEventListener();
    } catch (error) {
      console.error("[instrumentation] startEventListener failed:", error);
    }

    // Restarts that were planned before the panel went down: the plans are
    // on record, the timers that carry them out are not.
    try {
      const { armScheduledRestarts } = await import("@/lib/services/scheduled-restart.service");
      await armScheduledRestarts();
    } catch (error) {
      console.error("[instrumentation] armScheduledRestarts failed:", error);
    }

    // Moves of servers between hosts that the last process left under way:
    // ended in a known state, and their cleanups done once a host is back.
    // Not awaited: a server a move had stopped is started again on its
    // source, which takes a while; the boot start leaves a moved server alone.
    void (async () => {
      const { settleRuns } = await import("@/lib/services/host-empty.service");
      await settleRuns();
      const { watchMoves } = await import("@/lib/services/server-move.service");
      watchMoves();
    })().catch((error) => console.error("[instrumentation] watchMoves failed:", error));

    // Not awaited: starting servers takes a while, and the panel is not
    // ready to serve requests until this function has returned.
    void import("@/lib/docker/boot-start")
      .then(({ startServersAfterHostBoot }) => startServersAfterHostBoot())
      .catch((error) => console.error("[instrumentation] startServersAfterHostBoot failed:", error));

    try {
      const { getUpdateStatus } = await import("@/lib/services/app-version.service");
      const s = await getUpdateStatus();
      if (s.updateAvailable) {
        console.warn(`[aethera] ⬆ Update available: ${s.current} → ${s.latest} (${s.channel}). Update via Admin → System.`);
      } else {
        console.log(`[aethera] Version ${s.current} is up to date.`);
      }
    } catch (error) {
      console.error("[instrumentation] version check failed:", error);
    }
  }
}
