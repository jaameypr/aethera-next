import type { DockerClient } from "./docker-client";
import { DOCKER_CALL_MS, within } from "./port-probe";

/**
 * Which machine a Docker belongs to, as far as Docker says. Both answers are
 * null when it does not answer (in DOCKER_CALL_MS), so whoever asks never
 * waits on a Docker that hangs.
 */

/** Docker's own id of this installation: the same after a restart, another one on another machine. */
export async function engineId(docker: DockerClient): Promise<string | null> {
  try {
    const info = (await within(docker.info(), DOCKER_CALL_MS, "Docker")) as { ID?: unknown } | null;
    const id = info?.ID;
    return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : null;
  } catch {
    return null;
  }
}

/** One label of a volume; null too when there is no such volume, or no such label on it. */
export async function volumeLabel(docker: DockerClient, volume: string, label: string): Promise<string | null> {
  try {
    const found = (await within(docker.getVolume(volume).inspect(), DOCKER_CALL_MS, "Docker")) as {
      Labels?: Record<string, unknown> | null;
    };
    const labels = found?.Labels ?? {};
    const value = Object.hasOwn(labels, label) ? labels[label] : null;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}
