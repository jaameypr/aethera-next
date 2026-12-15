/** What may be done to a service from its page and the list (#59): CloudNet's own three targets of a lifecycle change, and nothing else. */
export const SERVICE_CHANGES = Object.freeze(["start", "stop", "restart"] as const);
export type ServiceChange = (typeof SERVICE_CHANGES)[number];

export function isServiceChange(v: unknown): v is ServiceChange {
  return typeof v === "string" && (SERVICE_CHANGES as readonly string[]).includes(v);
}
