import { CONTAINER_PREFIX_MC } from "@/host/container-spec";
import { isRoutableServer } from "@/host/rules/routing";

/**
 * Whether the router can reach a server by its container's name: one DNS
 * label (at most 63 characters, not ending in a dash) of what the panel makes
 * (isRoutableServer). Making a route to any other is refused
 * (assertRoutableContainer), and one a record holds all the same is left out
 * of its host's wish (wishFor), where it would make a node's guard refuse the
 * whole wish.
 */
export function isRoutableContainer(server: { projectKey: string; identifier: string }): boolean {
  const container = `${CONTAINER_PREFIX_MC}${server.projectKey}-${server.identifier}`;
  return container.length <= 63 && !container.endsWith("-") && isRoutableServer(server);
}
