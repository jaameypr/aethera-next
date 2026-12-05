import os from "node:os";
import path from "node:path";
import { readdir, stat } from "node:fs/promises";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { assertServerRef } from "../paths";
import type { HostServerDir, HostSystem } from "../types";

/** Bytes of everything below `dir`. 0 if it cannot be read. */
export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirSize(full);
    } else {
      try {
        const s = await stat(full);
        total += s.size;
      } catch {
        // file removed between readdir and stat
      }
    }
  }
  return total;
}

export function createLocalSystem(deps: LocalHostDeps): HostSystem {
  return {
    async ping() {
      const docker = await deps.docker.getDockerClient();
      await docker.ping();
    },

    // Inside a container `os.uptime()` is the host's uptime, not the container's.
    async uptimeSeconds() {
      return os.uptime();
    },

    async health() {
      const orch = await deps.docker.getOrchestrator();
      const health = orch.health();
      return {
        daemon: health?.daemon ?? "disconnected",
        circuit: health?.circuit ?? "open",
        activeStreams: health?.activeStreams ?? 0,
        pendingOperations: health?.pendingOperations ?? 0,
      };
    },

    async memory() {
      return { total: os.totalmem(), free: os.freemem() };
    },

    async diskUsage() {
      const dataDir = deps.storage.getDataDir();
      const backupDir = deps.storage.getBackupDir();
      const [dataSize, backupSize] = await Promise.all([dirSize(dataDir), dirSize(backupDir)]);
      return {
        dataDir: { path: dataDir, size: dataSize },
        backupDir: { path: backupDir, size: backupSize },
      };
    },
  };
}

export function createLocalServerDir(deps: LocalHostDeps): HostServerDir {
  return {
    async ensure(server) {
      assertServerRef(server);
      // A new server's folder: never one of the older naming.
      await deps.storage.ensureServerDir(server.projectKey, server.identifier);
    },

    async size(server) {
      assertServerRef(server);
      return deps.storage.getServerDirSize(
        server.projectKey,
        server.identifier,
        olderFolderCheck(deps, server),
      );
    },

    async remove(server) {
      assertServerRef(server);
      await deps.storage.deleteServerDir(
        server.projectKey,
        server.identifier,
        olderFolderCheck(deps, server),
      );
    },

    async locate(server) {
      assertServerRef(server);
      const dir = await deps.storage.resolveServerDataPath(
        server.projectKey,
        server.identifier,
        olderFolderCheck(deps, server),
      );
      const exists = await stat(dir).then(
        () => true,
        () => false,
      );
      return { path: dir, folder: path.basename(dir), exists };
    },
  };
}
