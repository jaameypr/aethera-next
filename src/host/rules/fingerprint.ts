import { createHash } from "node:crypto";

/**
 * Label that records which settings a server container was created from.
 *
 * A stopped container is kept so the server can be started again quickly, but
 * a container can only ever run with the settings it was created with. On
 * start the label is compared with the server's current settings: if they
 * differ, the container is replaced instead of restarted.
 */
export const CONFIG_LABEL = "aethera.config";

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, stable(v)]),
    );
  }
  return value;
}

/** Same settings give the same fingerprint, whatever order the keys are in. */
export function fingerprintConfig(config: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stable(config)))
    .digest("hex")
    .slice(0, 16);
}
