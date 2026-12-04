import "server-only";

/**
 * Seconds Docker waits between asking a server to stop and killing it.
 *
 * On the stop signal the Minecraft image tells the server to save and shut
 * down, and itself waits up to 60 seconds for that. Docker must wait a little
 * longer, or it kills a large server in the middle of saving its world.
 */
export const STOP_TIMEOUT_SECONDS = 70;

/**
 * Which servers have a start/stop running in this process right now.
 *
 * While one runs, the status in the database ("starting"/"stopping") belongs
 * to it and nothing else may overwrite it. A transitional status with no
 * operation behind it was left by a process that has since exited (panel
 * update, crash) and would otherwise never be resolved.
 *
 * Kept on globalThis so a dev-server module reload does not forget operations
 * that are still running.
 */
const registry = globalThis as typeof globalThis & {
  __aetheraLifecycleOps?: Map<string, number>;
};
const active = (registry.__aetheraLifecycleOps ??= new Map<string, number>());

/**
 * Marks an operation as running. Call before claiming the status in the
 * database, and call the returned function when the operation has finished.
 */
export function holdLifecycleOp(serverId: string): () => void {
  active.set(serverId, (active.get(serverId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (active.get(serverId) ?? 1) - 1;
    if (remaining <= 0) active.delete(serverId);
    else active.set(serverId, remaining);
  };
}

export function isLifecycleOpActive(serverId: string): boolean {
  return active.has(serverId);
}
