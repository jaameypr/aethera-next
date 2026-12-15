import "server-only";

import { EMPTY_NETWORK_STATE, type NetworkServiceState, type NetworkState } from "./state-types";

// stub: replaced by the state stream (#58a). Only the signatures are the contract.

export async function getNetworkState(_networkId: string): Promise<NetworkState> {
  return EMPTY_NETWORK_STATE;
}

export function watchNetworkState(_networkId: string, _listener: (state: NetworkState) => void): () => void {
  return () => {};
}

export async function serviceOf(
  _networkId: string,
  _name: string,
): Promise<{ service: NetworkServiceState; nodeId: string } | null> {
  return null;
}
