import "server-only";

import { STAGED_MAX_AGE_MS } from "@/host/limits";
import { getLocalHost, panelStore } from "@/lib/hosts";

/**
 * Uploads that arrive in pieces are kept until they are imported or taken by
 * a server. One that is left (the browser was closed, the import failed) is
 * removed after STAGED_MAX_AGE_MS: when the panel starts, and once a day.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Removes what waited too long. Says how many files went. */
export async function sweepStagedUploads(): Promise<number> {
  // The uploads in pieces of imports and modpacks first: the backups' and the
  // packs' sweeps take their files, not their records.
  const [importPieces, packPieces] = await Promise.all([
    panelStore().importUploads.sweepStaged(STAGED_MAX_AGE_MS),
    panelStore().packUploads.sweepStaged(STAGED_MAX_AGE_MS),
  ]);
  const [imports, packs, pieces] = await Promise.all([
    getLocalHost().backups.sweepStaged(STAGED_MAX_AGE_MS),
    panelStore().packs.sweepStaged(STAGED_MAX_AGE_MS),
    panelStore().pieceUploads.sweepStaged(STAGED_MAX_AGE_MS),
  ]);
  const removed = importPieces + packPieces + imports + packs + pieces;
  if (removed > 0) {
    console.info(`[staged-uploads] Removed ${removed} upload(s) that waited more than a day`);
  }
  return removed;
}

function sweep(): void {
  sweepStagedUploads().catch((err) =>
    console.warn("[staged-uploads] Could not remove old uploads:", err),
  );
}

/** Sweeps now and once a day after that. Returns a function that stops it. */
export function scheduleStagedUploadSweep(): () => void {
  sweep();
  const timer = setInterval(sweep, DAY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
