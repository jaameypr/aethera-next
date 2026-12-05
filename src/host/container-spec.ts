import type { ContainerSpec } from "./types";

/** What a spec may set. Everything else of a container is the host's to decide. */
const SPEC_FIELDS = [
  "preset",
  "image",
  "tag",
  "env",
  "ports",
  "labels",
  "restartPolicy",
  "resources",
  "stopTimeout",
  "interactive",
] as const satisfies readonly (keyof ContainerSpec)[];

/**
 * Reduces a container configuration to what a host accepts: the fields of a
 * spec, and nothing else. A name, a mount, privileges or a network mode are
 * dropped here; the host sets name and mount itself and never sets the rest.
 */
export function toContainerSpec(config: object): ContainerSpec {
  const source = config as Record<string, unknown>;
  const spec: Record<string, unknown> = {};
  for (const field of SPEC_FIELDS) {
    if (source[field] !== undefined) spec[field] = source[field];
  }
  return spec as ContainerSpec;
}
