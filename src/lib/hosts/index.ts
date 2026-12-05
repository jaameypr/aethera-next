import "server-only";

import * as orchestrator from "@/lib/docker/orchestrator";
import * as storage from "@/lib/docker/storage";
import { HostError } from "@/host/errors";
import { createLocalHost, LOCAL_HOST_ID } from "@/host/local";
import type { Host, ServerRef } from "@/host/types";

/**
 * Where the panel gets its hosts from.
 *
 * A server (and a backup) is on a host. Without a value that is the local
 * host: the machine the panel itself runs on. Services do the database work
 * and the rules, and ask the host for everything that touches Docker or the
 * disk.
 */

export { LOCAL_HOST_ID };
export type { Host, ServerRef };

let localHost: Host | null = null;

/**
 * The machine the panel runs on.
 *
 * It is built on the panel's own Docker and storage modules, so the modules
 * and the self-update, which stay on the panel's machine, share one Docker
 * client with it. The host object itself holds no state.
 */
export function getLocalHost(): Host {
  return (localHost ??= createLocalHost({ docker: orchestrator, storage }));
}

/** The host a server or a backup is on. No value means the local host. */
export function hostFor(record: { host?: string | null } | null | undefined): Host {
  const id = record?.host;
  if (!id || id === LOCAL_HOST_ID) return getLocalHost();
  throw new HostError("HOST_UNREACHABLE", `Host "${id}" is not known to this panel`);
}

/** How a host is told which server a call is about. */
export function serverRef(server: {
  _id: { toString(): string };
  projectKey: string;
  identifier: string;
}): ServerRef {
  return {
    id: server._id.toString(),
    projectKey: server.projectKey,
    identifier: server.identifier,
  };
}

/**
 * The data folder that goes into the fingerprint of a server's container
 * settings (see config-fingerprint).
 *
 * The folder itself is the host's business. Its path is part of the
 * fingerprint only because it always was: leaving it out now would make every
 * existing container look as if its settings had changed.
 */
export function fingerprintDataDir(server: { projectKey: string; identifier: string }): string {
  return storage.getServerDataPath(server.projectKey, server.identifier);
}
