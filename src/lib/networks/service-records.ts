import "server-only";

import { canonicalId } from "./ids";
import { serviceOf } from "./network-state";
import { isServiceName } from "./service-names";
import { rememberStaticServices, serviceRecord, type NetworkServiceRecord } from "./service-memory";

/**
 * The records of a network's static services (#59), for whoever attaches
 * something to one: see the model. Every one belongs to one network, and is
 * looked up by that network and its name.
 */
export { forgetServicesOfNode, listServiceRecords, rememberStaticServices, type NetworkServiceRecord } from "./service-memory";

/**
 * The record of a static service of this network, made now if this is the
 * first time it is seen. null for a rotating one, and for one that the panel
 * has never seen here. While nobody can say which services there are, and
 * there is no record, it throws why (serviceOf).
 */
export async function networkServiceRecord(networkId: string, name: string): Promise<NetworkServiceRecord | null> {
  if (!canonicalId(networkId) || !isServiceName(name)) return null;
  const known = await serviceRecord(networkId, name);
  if (known) return known;
  const found = await serviceOf(networkId, name);
  if (!found?.service.static) return null;
  return (await rememberStaticServices(networkId, [found.service])).find((r) => r.name === name) ?? null;
}
