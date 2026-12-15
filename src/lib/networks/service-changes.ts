/**
 * What may be done to a service from its page and the list (#59). "stop" asks
 * the service itself to end, with its own command; "force" has CloudNet end
 * it, which kills it when it is not done in time.
 */
export const SERVICE_CHANGES = Object.freeze(["start", "stop", "restart", "force"] as const);
export type ServiceChange = (typeof SERVICE_CHANGES)[number];

export function isServiceChange(v: unknown): v is ServiceChange {
  return typeof v === "string" && (SERVICE_CHANGES as readonly string[]).includes(v);
}
