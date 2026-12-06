/**
 * Host code: everything that touches Docker and the disk of a machine that
 * runs servers. It imports neither the panel's framework nor its database, so
 * the same code can be built into a runner on another machine.
 */
export * from "./types";
export * from "./errors";
export * from "./limits";
export { toContainerSpec } from "./container-spec";
export { guardHost } from "./guard";
export {
  assertPlainName,
  assertServerRef,
  isInsideDir,
  isPlainName,
  isVisibleName,
  resolveInside,
  sanitizeBackupFilename,
} from "./paths";
export { CRASH_LOOP_LIMIT, CRASH_STREAK_GAP_MS, nextCrash, type CrashStreak } from "./rules/crash";
export { HOST_BOOT_WINDOW_SECONDS, hostJustBooted } from "./rules/boot";
export { CONFIG_LABEL, fingerprintConfig } from "./rules/fingerprint";
export {
  createLocalHost,
  createPanelStore,
  LOCAL_HOST_ID,
  type LocalHostDeps,
  type PanelStoreDeps,
} from "./local";
