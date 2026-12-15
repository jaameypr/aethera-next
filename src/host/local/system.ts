import os from "node:os";
import path from "node:path";
import { stat, statfs } from "node:fs/promises";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import { sizeInside } from "./contained-file";
import { assertServerRef } from "../paths";
import type { DiskSpace, HostServerDir, HostSystem } from "../types";

/** The size and free space of the file system `dir` is on; null if it is not there. */
async function diskSpace(dir: string): Promise<DiskSpace | null> {
  try {
    const fs = await statfs(dir);
    return { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
  } catch {
    return null;
  }
}

/**
 * Bytes of the plain files below `dir`. A link counts as nothing, and
 * nothing behind it is looked at (see contained-file). 0 if it cannot be read.
 */
export async function dirSize(dir: string): Promise<number> {
  return sizeInside(dir);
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

    async capacity() {
      const [data, backup] = await Promise.all([
        diskSpace(deps.storage.getDataDir()),
        diskSpace(deps.storage.getBackupDir()),
      ]);
      return {
        memory: { total: os.totalmem(), free: os.freemem() },
        cores: os.availableParallelism(),
        disk: { data, backup },
      };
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
      // A new server's folder: never one of the older naming, and never one
      // a deleted server left behind (that is moved aside, and said).
      let movedAside: string | null = null;
      await deps.storage.ensureServerDir(server.projectKey, server.identifier, undefined, {
        newServer: true,
        onMovedAside: (folder) => (movedAside = folder),
      });
      return { movedAside };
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
