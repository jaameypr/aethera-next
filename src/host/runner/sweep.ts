import type { Host } from "../types";
import type { LocalPorts } from "../local/ports";

/**
 * Removes the port probes a check left on the node when the runner stopped
 * in the middle of it (see removeLeftoverProbes): once, at the runner's
 * start. A failure is said in the log; the runner goes on.
 */
export function removeLeftoverProbes(
  ports: Pick<LocalPorts, "removeLeftovers">,
  log: (message: string) => void = (message) => console.warn(message),
): Promise<void> {
  return ports.removeLeftovers().then(
    (removed) => {
      if (removed > 0) log(`[aethera] Removed ${removed} port probe(s) left by a check that did not end.`);
    },
    (err: unknown) =>
      log(`[aethera] Removing left-over port probes failed: ${err instanceof Error ? err.message : String(err)}`),
  );
}

/** How old a copy left by a restore that did not end may get on a node. */
export const RESTORE_COPY_MAX_AGE_MS = 24 * 60 * 60_000;
/** How often the runner looks. */
export const SWEEP_EVERY_MS = 6 * 60 * 60_000;

/**
 * Removes from the node's backup folder what a restore from another host
 * left there when it did not end (the panel or this runner stopped in the
 * middle of it): once now, then every `everyMs`, until `signal` ends it.
 */
export function keepBackupFolderClean(
  host: Host,
  options: { everyMs?: number; maxAgeMs?: number; signal: AbortSignal; log?: (message: string) => void },
): void {
  const log = options.log ?? ((message: string) => console.warn(message));
  const sweep = () => {
    if (options.signal.aborted) return;
    host.backups.sweepStaged(options.maxAgeMs ?? RESTORE_COPY_MAX_AGE_MS).then(
      (removed) => {
        if (removed > 0) log(`[aethera] Removed ${removed} file(s) left by a restore that did not end.`);
      },
      (err: unknown) => log(`[aethera] Clearing the backup folder failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  };
  sweep();
  const timer = setInterval(sweep, options.everyMs ?? SWEEP_EVERY_MS);
  timer.unref?.();
  options.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
