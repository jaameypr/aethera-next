import type { NetworkAccess } from "./network-access";
import type { NetworkState } from "./state-types";

/**
 * The state of a network as a member of it may see it. Who may only look
 * (network.view without network.services) is not told the ports of the
 * services: they are where each server behind the proxy can be reached, and
 * no page for looking needs them. Nodes' addresses, players' addresses and
 * what a task is configured with are in nobody's state (cloudnet-parse.ts).
 */
export function stateFor(access: Pick<NetworkAccess, "permissions">, state: NetworkState): NetworkState {
  if (access.permissions.has("network.services")) return state;
  return { ...state, services: state.services.map((service) => ({ ...service, port: null })) };
}
