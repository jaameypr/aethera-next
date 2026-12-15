// stub: replaced by the state stream
import "server-only";

import { EMPTY_NETWORK_STATE, type NetworkServiceState, type NetworkState } from "./state-types";

/** The newest known state, read now if it is older than a few seconds. */
export async function getNetworkState(_networkId: string): Promise<NetworkState> {
  return EMPTY_NETWORK_STATE;
}

export function watchNetworkState(_networkId: string, _listener: (state: NetworkState) => void): () => void {
  return () => {};
}

/** The service of this network, and the connected panel node to ask about it. */
export async function serviceOf(
  _networkId: string,
  _name: string,
): Promise<{ service: NetworkServiceState; nodeId: string } | null> {
  return null;
}
