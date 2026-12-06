import "server-only";

import { HostError } from "@/host/errors";
import { isLocalHost } from "@/lib/hosts";
import { isNodeId } from "@/host/protocol/messages";
import { isOnline } from "./presence";
import { NODE_UNREACHABLE_MESSAGE } from "./remote-host";

/**
 * What a server on a node cannot do now. Each refusal comes before anything
 * is claimed or written, so the server stays as it was.
 */

/**
 * A server on a node that cannot be reached: no start, stop or restart is
 * tried (it would fail, and nothing is decided about the server from that).
 * Its stored status stays as it is.
 */
export function assertHostReachable(server: { host?: string | null }): void {
  if (isLocalHost(server)) return;
  if (!isNodeId(server.host) || !isOnline(server.host)) {
    throw new HostError("HOST_UNREACHABLE", NODE_UNREACHABLE_MESSAGE);
  }
}

/** Whether the host of a server can be asked now: the local one always, a node while it is online. */
export function isHostReachable(server: { host?: string | null }): boolean {
  if (isLocalHost(server)) return true;
  return isNodeId(server.host) && isOnline(server.host);
}
