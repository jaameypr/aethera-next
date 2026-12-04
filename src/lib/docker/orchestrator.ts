import "server-only";

import {
  createClient,
  createOrchestrator,
  definePreset,
  type ContainerConfig,
} from "@pruefertit/docker-orchestrator";
import type { Orchestrator } from "@pruefertit/docker-orchestrator";

export type { ContainerConfig };
export type DockerClient = Awaited<ReturnType<typeof createClient>>["docker"];

export const CONTAINER_PREFIX_MC = "aethera-mc-";

let _orchestrator: Orchestrator | null = null;
let _docker: DockerClient | null = null;
let _initPromise: Promise<void> | null = null;

async function init(): Promise<void> {
  if (_orchestrator) return;

  if (!_initPromise) {
    _initPromise = (async () => {
      const { docker } = await createClient();
      _docker = docker;

      const orch = createOrchestrator(docker, {
        defaultNetwork: "aethera-net",
      });

      // Minecraft preset — itzg/minecraft-server.
      //
      // No gracefulStop: it types "stop" into the server console and waits for
      // the container to exit. The server then exits on its own, which Docker
      // treats like a crash and answers by restarting the container (restart
      // policy), so the stop ended with the server booting again. A plain
      // Docker stop is already graceful: the image saves the world and shuts
      // the server down when it receives the stop signal, and a container
      // stopped that way is not restarted.
      //
      // No readyCheck: a deploy returns once the container runs. Modpacks can
      // take many minutes to install before the server is up, far longer than
      // any timeout a start request should wait for.
      orch.presets.register(
        definePreset({
          name: "minecraft",
          config: {
            image:
              process.env.AETHERA_MINECRAFT_IMAGE || "itzg/minecraft-server",
            tag: "stable",
            env: { EULA: "TRUE", TYPE: "VANILLA" },
            mounts: [],
            labels: { "aethera.type": "minecraft" },
          },
        }),
      );

      _orchestrator = orch;
    })();
  }

  try {
    await _initPromise;
  } catch (err) {
    // Docker was not reachable. Forget the attempt so the next call tries
    // again instead of failing forever with the same stored error.
    _initPromise = null;
    throw err;
  }
}

export async function getOrchestrator(): Promise<Orchestrator> {
  await init();
  return _orchestrator!;
}

export async function getDockerClient(): Promise<DockerClient> {
  await init();
  return _docker!;
}
