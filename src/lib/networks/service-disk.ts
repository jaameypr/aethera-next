import "server-only";

import { isHostError } from "@/host/errors";
import { ProtocolError } from "@/host/protocol/check";
import { filePath } from "@/host/protocol/cloudnet-files";
import { HttpError } from "@/lib/api/errors";
import type { ProjectLogAction } from "@/lib/db/models/project-log";
import { assertCloudnetReachable } from "@/lib/nodes/cloudnet.service";
import { changeWithEntry } from "./network-log";
import type { NetworkAccess } from "./network-access";
import { listNodesOfNetwork, nodeOfNetwork, type NetworkNodeRow } from "./network-nodes";
import { networkServiceRecord, type NetworkServiceRecord } from "./service-records";
import { serviceNameOf } from "./service-names";

/**
 * A static service's folder on its node (#60, #61): which one a request is
 * about, and how a change to it is written to the network's log.
 */
export interface ServicePlace {
  access: NetworkAccess;
  service: NetworkServiceRecord;
  node: NetworkNodeRow;
}

/** The node a service's files are on: the one it was last seen on, or the only one the network has. */
async function nodeWithFiles(access: NetworkAccess, service: NetworkServiceRecord): Promise<NetworkNodeRow> {
  if (service.nodeId !== null) return nodeOfNetwork(access, service.nodeId);
  const nodes = (await listNodesOfNetwork(access.id)).filter((n) => n.state === "active");
  if (nodes.length !== 1) {
    throw new HttpError(409, "It is not known yet which node has this service's files", "SERVICE_NODE_UNKNOWN");
  }
  return nodes[0];
}

/**
 * The static service `segment` names in this network, with its node. 404
 * for a rotating one, which keeps no files, and for one of another network;
 * HOST_UNREACHABLE while nobody can say whether there is one.
 */
export async function servicePlace(access: NetworkAccess, segment: string): Promise<ServicePlace> {
  const name = serviceNameOf(segment);
  const service = name ? await networkServiceRecord(access.id, name) : null;
  if (!service) throw new HttpError(404, "This network has no static service of that name", "SERVICE_GONE");
  return { access, service, node: await nodeWithFiles(access, service) };
}

/** A path inside a service's folder, as the node takes it; "" for the folder itself, where that is allowed. */
export function servicePathOf(value: unknown, o: { folderItself?: boolean } = {}): string {
  try {
    return filePath(value, o).join("/");
  } catch (err) {
    if (err instanceof ProtocolError) throw new HttpError(400, err.message, "PATH_INVALID");
    throw err;
  }
}

/** The refusals the node (or the panel, before it asked) gives before anything was changed. */
const NOTHING_CHANGED = new Set([
  "REFUSED",
  "NOT_FOUND",
  "TOO_LARGE",
  "LINK_REFUSED",
  "FILE_EXISTS",
  "FILE_CHANGED",
  "NOT_TEXT",
  "NO_DISK_ROOM",
  "BACKUP_BUSY",
  "BACKUP_CHANGED",
  "FILES_CHANGING",
  "HELPER_BUSY",
  "NODE_UPDATING",
  "FILES_HELPER_MISSING",
  "RUNNER_TOO_OLD",
  "WRONG_ROLE",
  "NODE_BUSY",
]);

const codeIn = (err: unknown) => (isHostError(err) || err instanceof HttpError ? err.code : undefined);

/** Whether a failure says that nothing was changed; any other leaves that open. */
export function nothingChanged(err: unknown): boolean {
  const code = codeIn(err);
  return code !== undefined && NOTHING_CHANGED.has(code);
}

/** A service on a node, as far as an entry in the log names it. */
export interface LoggedPlace {
  access: Pick<NetworkAccess, "id" | "key" | "name">;
  service: { name: string };
  node: { id: string; name: string };
}

function placeDetails({ access, service, node }: LoggedPlace): Record<string, unknown> {
  return {
    networkId: access.id,
    networkKey: access.key,
    networkName: access.name,
    nodeId: node.id,
    nodeName: node.name,
    service: service.name,
  };
}

/**
 * `change` with its entry in the network's log: written before the change,
 * taken back when it was refused with nothing changed, and marked as unknown
 * when nobody can say (the node went away in the middle), or as done in part
 * where a folder could not be deleted whole.
 */
export async function withEntry<T>(
  place: LoggedPlace,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
  change: () => Promise<T>,
): Promise<T> {
  let ended: { answer: T } | { refusal: unknown } | null = null;
  await changeWithEntry(place.access.id, action, actorId, { ...placeDetails(place), ...details }, async () => {
    try {
      ended = { answer: await change() };
      return true;
    } catch (err) {
      if (!nothingChanged(err)) throw err;
      ended = { refusal: err };
      return false;
    }
  }, (err) => (codeIn(err) === "NOT_ALL_REMOVED" ? "partly" : "unknown"));
  const done = ended as unknown as { answer: T } | { refusal: unknown };
  if ("refusal" in done) throw done.refusal;
  return done.answer;
}

/**
 * The same for an order to the service's node. One that is away is told
 * first: after the order was given, "not reachable" means that nobody knows.
 */
export async function loggedOrder<T>(
  place: LoggedPlace,
  action: ProjectLogAction,
  actorId: string,
  details: Record<string, unknown>,
  order: () => Promise<T>,
): Promise<T> {
  await assertCloudnetReachable(place.node.id);
  return withEntry(place, action, actorId, details, order);
}
