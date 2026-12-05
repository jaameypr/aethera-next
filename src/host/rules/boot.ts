/**
 * A program that comes up this soon after its host did was started by the
 * host booting. Later than that, the program itself was restarted (an update,
 * a crash): servers that are stopped then were stopped on purpose.
 */
export const HOST_BOOT_WINDOW_SECONDS = 10 * 60;

/** True when the host came up so recently that this start is part of its boot. */
export function hostJustBooted(uptimeSeconds: number): boolean {
  return uptimeSeconds <= HOST_BOOT_WINDOW_SECONDS;
}
