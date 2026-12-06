/** How Docker says that a port could not be published because it is in use. */
const IN_USE = [
  // Another container has it.
  /port is already allocated/i,
  // A program of the host has it.
  /address already in use/i,
  // The same, as Windows says it (Docker Desktop).
  /only one usage of each socket address/i,
];

/** Whether Docker's error text says a port it was to publish is in use. */
export function saysPortInUse(text: string): boolean {
  return IN_USE.some((pattern) => pattern.test(text));
}

/**
 * What a server's stored container status is when its container could not
 * start because its port is in use: the page shows its own text for it.
 */
export const PORT_IN_USE_STATUS = "Port already in use";
