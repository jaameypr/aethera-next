import type { Host } from "../types";
import { createLocalContainers } from "./containers";
import { defaultLocalHostDeps, type LocalHostDeps } from "./deps";
import { createLocalPorts } from "./ports";
import { createLocalServerDir, createLocalSystem } from "./system";

export type { LocalHostDeps };

/** The id of the host that is the machine this program runs on. */
export const LOCAL_HOST_ID = "local";

/**
 * The host that is this machine: Docker through its socket, the directories
 * on its disk.
 */
export function createLocalHost(deps: LocalHostDeps = defaultLocalHostDeps): Host {
  return {
    id: LOCAL_HOST_ID,
    containers: createLocalContainers(deps),
    ports: createLocalPorts(deps),
    serverDir: createLocalServerDir(deps),
    system: createLocalSystem(deps),
  };
}
