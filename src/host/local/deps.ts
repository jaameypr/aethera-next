import * as dockerClient from "./docker-client";
import * as storage from "./storage";
import type { PortProbe } from "./port-probe";
import type { ServerRef } from "../types";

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
  /**
   * Whether a server may use the folder of the older naming, `<identifier>`
   * (and have it renamed to `<project>-<identifier>` on its next start). Only
   * whoever knows every server of the host can say: the folder must not be
   * one another server could claim. Left out, the host never uses such a
   * folder.
   */
  olderFolder?: (server: ServerRef) => Promise<boolean>;
  /**
   * The other server that could claim the server's folder of the older
   * naming as well, when the server could claim it itself; otherwise null.
   * The host does not start a server whose folder that may be: the start
   * would make a new, empty folder beside it. Left out, nothing is refused.
   */
  olderFolderRival?: (server: ServerRef) => Promise<{ projectKey: string; identifier: string } | null>;
}

/** The check the storage functions take, for one server. */
export function olderFolderCheck(deps: LocalHostDeps, server: ServerRef): storage.OlderFolderCheck {
  return async () => (deps.olderFolder ? deps.olderFolder(server) : false);
}

/** The host's own modules: what a program made only of host code uses. */
export const defaultLocalHostDeps: LocalHostDeps = { docker: dockerClient, storage };
