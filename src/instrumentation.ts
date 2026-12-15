export async function register() {
  // Only seed on the Node.js runtime (not edge)
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Server hardening as this panel applies it to the servers' containers of
    // its own machine: in effect, and the value it was read from.
    try {
      const { HARDENING_ENV, hardeningStartLog, PIDS_LIMIT_ENV, pidsLimitStartWarning } = await import(
        "@/host/rules/hardening"
      );
      const hardening = hardeningStartLog(process.env[HARDENING_ENV]);
      console.log(`[aethera] ${hardening.line}`);
      if (hardening.warning) console.warn(`[aethera] ${hardening.warning}`);
      const pids = pidsLimitStartWarning(process.env[PIDS_LIMIT_ENV]);
      if (pids) console.warn(`[aethera] ${pids}`);
    } catch (error) {
      console.error("[instrumentation] server hardening log failed:", error);
    }

    // The panel is one process per database: the lease is taken before
    // anything starts, and a second process exits here (panel-lease.ts). Not
    // while the app is built.
    if (process.env.NEXT_PHASE !== "phase-production-build") {
      try {
        const { enforceOneProcess } = await import("@/lib/services/panel-lease");
        await enforceOneProcess({
          // A stop (a restart, a self-update) gives the lease back at once, so
          // the process that comes next does not wait for it to run out.
          onStop: (stop) => {
            for (const signal of ["SIGTERM", "SIGINT"] as const) {
              process.once(signal, () => {
                // Next's own handler ends the process; without one, this does.
                void stop().finally(() => {
                  if (process.listenerCount(signal) === 0) process.exit(0);
                });
              });
            }
          },
        });
      } catch (error) {
        console.error("[instrumentation] one-process lease failed:", error);
      }
    }

    try {
      const { seed } = await import("@/lib/db/seed");
      await seed();
    } catch (error) {
      console.error("[instrumentation] Seed failed:", error);
    }

    // Maintenance (a move of the panel) holds across restarts: read it before
    // the first request.
    try {
      const { loadMaintenance } = await import("@/lib/services/maintenance");
      await loadMaintenance();
    } catch (error) {
      console.error("[instrumentation] loadMaintenance failed:", error);
    }

    // The first start after a restore on a new machine: the old machine's
    // containers are not here. Forgotten before anything compares servers
    // with Docker; the modules' containers are made again in the background.
    try {
      const { forgetOldContainers, remakeModules } = await import("@/lib/services/panel-move.service");
      if (await forgetOldContainers()) {
        void remakeModules().catch((error) => console.error("[instrumentation] remakeModules failed:", error));
      }
    } catch (error) {
      console.error("[instrumentation] repairAfterRestore failed:", error);
    }

    try {
      const { resetStuckJobs } = await import("@/lib/workers/backup-runner");
      await resetStuckJobs();
    } catch (error) {
      console.error("[instrumentation] resetStuckJobs failed:", error);
    }

    // Backups on this machine without a checksum (those v1.3.0 completed at
    // its first start, those of before): each archive is read once to work
    // one out, one after the other with a pause after each, in the
    // background. After the reset above, which completes those v1.2 left
    // unfinished.
    void import("@/lib/services/backup-strategy.service")
      .then(({ keepMissingChecksums }) => keepMissingChecksums())
      .catch((error) => console.error("[instrumentation] keepMissingChecksums failed:", error));

    // Jobs that ended more than a week ago: removed now, after the reset has
    // read the jobs of before, and daily.
    try {
      const { scheduleEndedJobSweep } = await import("@/lib/services/ended-jobs");
      scheduleEndedJobSweep();
    } catch (error) {
      console.error("[instrumentation] scheduleEndedJobSweep failed:", error);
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

    // Each server's folder key (one folder name per host, kept by the
    // database): filled in for the servers that do not share their name,
    // left out for those that do. Renames nothing.
    try {
      const { assignFolderKeys } = await import("@/lib/services/server-folders.service");
      await assignFolderKeys();
    } catch (error) {
      console.error("[instrumentation] assignFolderKeys failed:", error);
    }

    // Each server's port keys (one server per port of a host, kept by the
    // database): filled in for servers stored before them, and put right
    // where a process stopped between two writes. A port two servers shared
    // from before is reserved by neither, and said.
    try {
      const { assignPortKeys } = await import("@/lib/services/port-reservations");
      await assignPortKeys();
    } catch (error) {
      console.error("[instrumentation] assignPortKeys failed:", error);
    }

    // Port probes a check left on this machine when the panel stopped in the
    // middle of one. Not awaited: a Docker that does not answer holds up nothing.
    void import("@/lib/hosts")
      .then(({ removeLeftoverProbes }) => removeLeftoverProbes())
      .then((removed) => {
        if (removed > 0) console.log(`[instrumentation] Removed ${removed} port probe(s) left by a check that did not end.`);
      })
      .catch((error) => console.error("[instrumentation] removeLeftoverProbes failed:", error));

    try {
      const { startEventListener } = await import("@/lib/docker/event-listener");
      await startEventListener();
    } catch (error) {
      console.error("[instrumentation] startEventListener failed:", error);
    }

    // A node that connects while a move to a new address is prepared gets
    // the address then.
    try {
      const { startPanelMoveAnnouncer } = await import("@/lib/services/panel-move.service");
      startPanelMoveAnnouncer();
    } catch (error) {
      console.error("[instrumentation] startPanelMoveAnnouncer failed:", error);
    }

    // Runners that come back after an update the panel ordered, or one done by hand.
    try {
      const { watchRunnerUpdates } = await import("@/lib/nodes/node-update.service");
      watchRunnerUpdates();
    } catch (error) {
      console.error("[instrumentation] watchRunnerUpdates failed:", error);
    }

    // What nodes say of their CloudNet, and updates of a network's CloudNet
    // the last process left under way: the nodes went on with them.
    try {
      const { watchCloudnetUpdates } = await import("@/lib/networks/cloudnet-update");
      await watchCloudnetUpdates();
    } catch (error) {
      console.error("[instrumentation] watchCloudnetUpdates failed:", error);
    }

    // The last known state of each CloudNet network: read when one of its
    // nodes connects, so that it is there when the node goes away again.
    try {
      const { followNetworkNodes } = await import("@/lib/networks/network-state");
      followNetworkNodes();
    } catch (error) {
      console.error("[instrumentation] followNetworkNodes failed:", error);
    }

    // Changes of a network's cluster the last process left under way: they
    // ended with it, and the Nodes tab says so.
    try {
      const { startClusters } = await import("@/lib/networks/cluster-job");
      await startClusters();
    } catch (error) {
      console.error("[instrumentation] startClusters failed:", error);
    }

    // Nodes that were away when one of their network was revoked: they shut
    // it out as soon as they are back.
    try {
      const { followShutOuts } = await import("@/lib/networks/cluster-shut-out");
      await followShutOuts();
    } catch (error) {
      console.error("[instrumentation] followShutOuts failed:", error);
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
    // The moves are watched first (settled now, and whenever a node
    // connects). Ending the runs of "empty this host" settles the moves too:
    // asked while that first pass runs, it waits for the pass after it
    // (settleMoves), so the panel's start settles them twice. It never holds
    // up a node that connects meanwhile.
    void (async () => {
      const { watchMoves } = await import("@/lib/services/server-move.service");
      watchMoves();
      const { settleRuns } = await import("@/lib/services/host-empty.service");
      await settleRuns();
    })().catch((error) => console.error("[instrumentation] settling moves and runs failed:", error));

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
