import "server-only";

// The Docker client is host code. This module keeps the old import path, and
// is what the panel-machine code (modules, self-update) and the local host
// share, so there is one client per process.
export {
  getOrchestrator,
  getDockerClient,
  CONTAINER_PREFIX_MC,
} from "@/host/local/docker-client";
export type { ContainerConfig, DockerClient } from "@/host/local/docker-client";
