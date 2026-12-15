import type { Host } from "../types";
import { createLocalAddons } from "./addons";
import { createLocalBackups } from "./backups";
import { createLocalContainers } from "./containers";
import { defaultLocalHostDeps, type LocalHostDeps } from "./deps";
import { createLocalFiles } from "./files";
import { createLocalPorts, type LocalPorts } from "./ports";
import { createLocalServerDir, createLocalSystem } from "./system";
import { createLocalTextFiles } from "./text-files";
import { createLocalTransfer } from "./transfer";
import { createLocalRouting, type LocalRouting } from "../routing";
import { createLocalFirewall, type LocalFirewall } from "../firewall";

export type { LocalHostDeps };
export { createPanelStore, type PanelStoreDeps } from "./panel-store";
export { listDataFolders, type DataFolder } from "./data-folders";
export { engineId, volumeLabel } from "./machine";

/** The id of the host that is the machine this program runs on. */
export const LOCAL_HOST_ID = "local";

/**
 * The host that is this machine: Docker through its socket, the directories
 * on its disk.
 */
export type LocalHost = Host & { routing: LocalRouting; firewall: LocalFirewall; ports: LocalPorts };

export function createLocalHost(
  deps: LocalHostDeps = defaultLocalHostDeps,
  options: { hostId?: string } = {},
): LocalHost {
  const routing = createLocalRouting(deps, { hostId: options.hostId ?? "local" });
  return {
    id: LOCAL_HOST_ID,
    routing,
    firewall: createLocalFirewall(deps),
    containers: createLocalContainers(deps, routing),
    ports: createLocalPorts(deps),
    serverDir: createLocalServerDir(deps),
    files: createLocalFiles(deps),
    textFiles: createLocalTextFiles(deps),
    addons: createLocalAddons(deps),
    backups: createLocalBackups(deps),
    system: createLocalSystem(deps),
    transfer: createLocalTransfer(deps),
  };
}
