import * as dockerClient from "./docker-client";
import * as storage from "./storage";
import type { PortProbe } from "./port-probe";

/**
 * What the local host is built on: the Docker client of this process and the
 * directories of this machine.
 *
 * Functions are looked up on these objects at the moment of a call, so the
 * program that builds the host decides which client and which directories it
 * uses (the panel hands in the modules it shares with its own machine code).
 */
export interface LocalHostDeps {
  docker: Pick<typeof dockerClient, "getDockerClient" | "getOrchestrator">;
  storage: Pick<
    typeof storage,
    | "getDataDir"
    | "getBackupDir"
    | "getUploadDir"
    | "getServerDataPath"
    | "resolveServerDataPath"
    | "ensureServerDir"
    | "deleteServerDir"
    | "getServerDirSize"
  >;
  /**
   * How the host asks Docker to publish a port for a moment, to see whether
   * the port is free. Left out, the host uses the image of the container this
   * program runs in, and listens on the port itself when it runs in none.
   */
  portProbe?: PortProbe;
}

/** The host's own modules: what a program made only of host code uses. */
export const defaultLocalHostDeps: LocalHostDeps = { docker: dockerClient, storage };
