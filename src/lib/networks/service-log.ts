import "server-only";

import { HttpError, INTERNAL_ERROR, INTERNAL_ERROR_TEXT } from "@/lib/api/errors";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { assertNetworkPermission, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { nodeOfNetwork } from "./network-nodes";
import type { NetworkPermission } from "./permissions";

/**
 * What every change of a service goes through (#59): its entry in the
 * network's log is there before anything is sent, and is marked with how it
 * ended; and the actor's right is looked at again right before it is sent.
 */

/** Writes the entry of something about to be sent; its id. Without one, nothing is sent. */
export async function writeEntry(
  access: NetworkAccess,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
): Promise<string> {
  const network = { networkId: access.id, networkKey: access.key, networkName: access.name };
  try {
    return await logNetworkAction(access.id, action, actorId, { ...network, ...details });
  } catch (err) {
    console.error(`[networks] ${action} could not be logged, so nothing was sent:`, err);
    throw new HttpError(500, INTERNAL_ERROR_TEXT, INTERNAL_ERROR);
  }
}

/** Sets fields of an entry's details; `undefined` removes one. Should that fail, the entry stays as it was written before, the safe side. */
export async function markEntry(entry: string, details: Record<string, unknown>): Promise<void> {
  const named = Object.entries(details).map(([name, value]) => [`details.${name}`, value] as const);
  const set = Object.fromEntries(named.filter(([, value]) => value !== undefined));
  const unset = Object.fromEntries(named.filter(([, value]) => value === undefined).map(([name]) => [name, 1]));
  try {
    await ProjectLogModel.updateOne(
      { _id: entry },
      { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    );
  } catch (err) {
    console.warn("[networks] An entry of a service could not be marked with how it ended:", err);
  }
}

/**
 * Throws unless the actor still has the permission in this very network (its
 * key may be another's by now), and the node is still in it: asked from the
 * records again, as the route looked before CloudNet was asked.
 */
export async function assertStillAllowed(
  access: NetworkAccess,
  actorId: string,
  permission: NetworkPermission,
  nodeId: string,
): Promise<void> {
  const now = await assertNetworkPermission(access.key, actorId, permission);
  if (now.id !== access.id) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  await nodeOfNetwork(now, nodeId);
}

/** Failures after which CloudNet certainly did nothing: the runner, or CloudNet's login, refused it, or there is no such service. */
const NOT_DONE = new Set(["RUNNER_TOO_OLD", "REFUSED", "PATH_REFUSED", "REST_AUTH_FAILED", "WRONG_ROLE", "SERVICE_GONE", "SERVICE_NOT_STARTED"]);

export function certainlyNotDone(code: string | undefined): boolean {
  return code !== undefined && NOT_DONE.has(code);
}
