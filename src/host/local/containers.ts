import {
  getMetrics,
  listContainers,
  pullImage,
  startContainer,
  stopContainer,
  streamMetrics,
  subscribeEvents,
  tailLogs,
  type ContainerConfig,
  type ContainerMetrics as LibraryMetrics,
} from "@pruefertit/docker-orchestrator";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { CONTAINER_PREFIX_MC } from "../container-spec";
import { followContainerLog } from "./log-follow";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import type { DockerClient } from "./docker-client";
import { hardenedSecurity, serverHardening } from "./hardening";
import { setAsideByMove } from "./move-marker";
import { toContainerSpec } from "../container-spec";
import { logTailLines } from "../limits";
import { HostError, isContainerNotFound } from "../errors";
import { assertServerRef } from "../paths";
import type {
  ContainerMetrics,
  ContainerSpec,
  HostContainerEvent,
  HostContainers,
  ServerRef,
} from "../types";

/** Where the game keeps its files inside the container. */
const DATA_MOUNT = "/data";

/*
 * Docker drops the stop signal for a container it is about to restart (its
 * process has just ended and the restart policy brings it back): the restart
 * still happens, nobody tells the new process to stop, and the stop ends after
 * its whole timeout by killing a server that is starting up. So a stop waits
 * until Docker has the process running again, for at most RESTART_WAIT_MS,
 * and then gives the new process a moment to set up its handling of the stop
 * signal (as the container's first process it would otherwise ignore it).
 */
const RESTART_WAIT_MS = 15_000;
const RESTART_POLL_MS = 100;
const RESTARTED_GRACE_MS = 1_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function isRestarting(client: DockerClient, containerId: string): Promise<boolean> {
  try {
    const data = await client.getContainer(containerId).inspect();
    return data?.State?.Restarting === true;
  } catch {
    // The stop itself says what is wrong.
    return false;
  }
}

async function untilRestarted(client: DockerClient, containerId: string): Promise<void> {
  const end = Date.now() + RESTART_WAIT_MS;
  let waited = false;
  while (await isRestarting(client, containerId)) {
    waited = true;
    if (Date.now() >= end) return;
    await sleep(RESTART_POLL_MS);
  }
  if (waited) await sleep(RESTARTED_GRACE_MS);
}

/** The name of a server's container. */
export function serverContainerName(server: ServerRef): string {
  return `${CONTAINER_PREFIX_MC}${server.projectKey}-${server.identifier}`;
}

/**
 * The configuration a server's container is created from: what the panel
 * asked for, under the server's name, with the server's own folder as its
 * only mount and the labels that say whose container it is. A spec cannot
 * ask for another mount, for privileges or for the host's network: those
 * fields are not taken over. Hardened (AETHERA_SERVER_HARDENING, see
 * hardening.ts), the host also drops capabilities and new privileges.
 */
export function containerConfig(
  server: ServerRef,
  spec: ContainerSpec,
  serverDir: string,
  options: { hardened?: boolean } = {},
): ContainerConfig {
  const config: Record<string, unknown> = { ...toContainerSpec(spec) };

  config.name = serverContainerName(server);
  config.mounts = [{ type: "bind", source: serverDir, target: DATA_MOUNT, readOnly: false }];
  config.labels = {
    ...spec.labels,
    "aethera.type": "minecraft",
    "aethera.identifier": server.identifier,
    "aethera.project": server.projectKey,
  };
  if (options.hardened) config.security = hardenedSecurity();
  return config as unknown as ContainerConfig;
}

async function isThere(file: string): Promise<boolean> {
  return lstat(file).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
      throw err;
    },
  );
}

/**
 * Refuses to start a server that has no folder here while its files may be
 * elsewhere here: set aside by a move (".aethera-left-<move id>", marked for
 * the server), or in a folder of the older naming that another server could
 * claim as well. The start would make an empty folder, a new world beside
 * the one that is there.
 */
async function refuseOverSetAside(deps: LocalHostDeps, server: ServerRef): Promise<void> {
  const dir = await deps.storage.resolveServerDataPath(
    server.projectKey,
    server.identifier,
    olderFolderCheck(deps, server),
  );
  if (await isThere(dir)) return;
  if (await setAsideByMove(deps.storage.getDataDir(), server)) {
    throw new HostError("REFUSED", "The server's files were set aside by a move; confirm the move or go back first");
  }
  // Which server the folder is, an admin says by giving it that server's name.
  const rival = deps.olderFolderRival && (await isThere(path.join(deps.storage.getDataDir(), server.identifier)))
    ? await deps.olderFolderRival(server)
    : null;
  if (rival) {
    const folder = `${server.projectKey}-${server.identifier}`;
    throw new HostError(
      "REFUSED",
      `The folder "${server.identifier}" of the older naming could be this server's or server ` +
        `${rival.projectKey}/${rival.identifier}'s, so the server is not started (it would start with a new, ` +
        `empty world). If the folder is this server's, rename it to "${folder}"; if it is not, make an empty ` +
        "folder of that name.",
    );
  }
}

function toMetrics(metrics: LibraryMetrics): ContainerMetrics {
  return {
    time: metrics.timestamp instanceof Date ? metrics.timestamp.getTime() : Date.now(),
    cpu: { percent: metrics.cpu.percent, cores: metrics.cpu.cores },
    memory: {
      usedBytes: metrics.memory.usedBytes,
      limitBytes: metrics.memory.limitBytes,
      percent: metrics.memory.percent,
    },
  };
}

function isoOrNull(time: unknown): string | null {
  if (!(time instanceof Date) || Number.isNaN(time.getTime())) return null;
  return time.toISOString();
}

export function createLocalContainers(deps: LocalHostDeps): HostContainers {
  const docker = () => deps.docker.getDockerClient();
  const orchestrator = () => deps.docker.getOrchestrator();

  return {
    async deploy(server, spec) {
      assertServerRef(server);
      // Before anything makes the server's folder.
      await refuseOverSetAside(deps, server);

      const orch = await orchestrator();
      const serverDir = deps.storage.getServerDataPath(server.projectKey, server.identifier);
      await deps.storage.ensureServerDir(
        server.projectKey,
        server.identifier,
        olderFolderCheck(deps, server),
      );

      const config = containerConfig(server, spec, serverDir, { hardened: serverHardening() });
      const deployed = (result: { containerId: string; status: string }) => ({
        containerId: result.containerId,
        status: result.status,
      });

      try {
        return deployed(await orch.deploy(config));
      } catch (deployErr: unknown) {
        const e = deployErr as { cause?: { json?: { message?: string } }; message?: string };
        const msg = e?.cause?.json?.message ?? e?.message ?? "";
        if (!msg.includes("is already in use")) throw deployErr;

        // A container with this server's name was left behind. Replace it.
        console.log(`[server] Removing stale container ${config.name} and retrying deploy`);
        const client = await docker();
        try {
          await client.getContainer(config.name!).remove({ force: true });
        } catch {
          // container might already be gone
        }
        return deployed(await orch.deploy(config));
      }
    },

    async inspect(containerId) {
      const client = await docker();
      let data;
      try {
        data = await client.getContainer(containerId).inspect();
      } catch (err) {
        if (isContainerNotFound(err)) return null;
        throw err;
      }

      const state = data.State;
      return {
        state: state
          ? {
              running: !!state.Running,
              exitCode: state.ExitCode ?? 0,
              oomKilled: !!state.OOMKilled,
              status: state.Status ?? (state.Running ? "running" : "exited"),
              startedAt: state.StartedAt,
            }
          : null,
        labels: { ...(data.Config?.Labels ?? {}) },
      };
    },

    async start(containerId) {
      await startContainer(await docker(), containerId);
    },

    async stop(containerId, timeoutSeconds) {
      const client = await docker();
      await untilRestarted(client, containerId);
      await stopContainer(client, containerId, timeoutSeconds);
    },

    async remove(containerId, how) {
      if (how.mode === "graceful") {
        const orch = await orchestrator();
        await orch.destroy(containerId, { timeout: how.stopTimeoutSeconds });
        return;
      }
      if (how.mode === "force") {
        const orch = await orchestrator();
        await orch.destroy(containerId, { force: true, removeVolumes: false });
        return;
      }

      const container = (await docker()).getContainer(containerId);
      // Normally already stopped; if not, let the server save first.
      await container.stop({ t: how.stopTimeoutSeconds }).catch(() => {});
      await container.remove({ force: true });
    },

    async list(options) {
      const containers = await listContainers(await docker(), options?.all ?? true);
      return containers.map((c) => ({
        id: c.id,
        name: c.name,
        image: c.image,
        state: c.state,
        status: c.status,
        ports: (c.ports ?? []).map((p) => ({
          privatePort: p.privatePort,
          ...(p.publicPort !== undefined ? { publicPort: p.publicPort } : {}),
          type: p.type,
        })),
        created: c.created,
      }));
    },

    async listRunningServers() {
      const client = await docker();
      const containers: { Id: string; State: string; Labels?: Record<string, string> }[] =
        await client.listContainers({
          filters: JSON.stringify({
            label: ["aethera.identifier"],
            status: ["running"],
          }),
        });
      return containers.map((c) => ({ id: c.Id, state: c.State, labels: { ...(c.Labels ?? {}) } }));
    },

    async pullImage(image) {
      await pullImage(await docker(), image);
    },

    async sendLine(containerId, line) {
      const orch = await orchestrator();
      await orch.attach.send(containerId, line);
    },

    async tailLogs(containerId, lines) {
      const entries = await tailLogs(await docker(), containerId, logTailLines(lines));
      return entries.map((entry) => ({
        stream: entry.stream,
        timestamp: isoOrNull(entry.timestamp),
        message: entry.message,
      }));
    },

    async followLogs(containerId, options, sink) {
      return followContainerLog(await docker(), containerId, options, sink);
    },

    async metrics(containerId) {
      return toMetrics(await getMetrics(await docker(), containerId));
    },

    async followMetrics(containerId, sink) {
      const stream = await streamMetrics(await docker(), containerId);
      stream.on("data", (metrics) => sink.onMetrics(toMetrics(metrics)));
      stream.on("error", (err) => sink.onError(err));
      stream.on("end", () => sink.onEnd());
      return { stop: () => stream.stop() };
    },

    async watchEvents(sink) {
      // One subscription: it reconnects by itself when the stream drops.
      const subscription = await subscribeEvents(await docker(), { type: "container" });
      subscription.on("event", (event) => {
        const timeNano = (event.raw as { timeNano?: number } | undefined)?.timeNano;
        const plain: HostContainerEvent = {
          action: event.action,
          containerId: event.actor.id,
          attributes: event.actor.attributes,
          time: event.timestamp instanceof Date ? event.timestamp.getTime() : Date.now(),
          ...(timeNano !== undefined ? { timeNano } : {}),
        };
        sink.onEvent(plain);
      });
      subscription.on("error", (err: unknown) => sink.onError(err));
      return { stop: () => subscription.unsubscribe() };
    },
  };
}
