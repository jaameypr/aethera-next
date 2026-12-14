import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { isContainerNotFound } from "@/host/errors";
import { getLocalHost, hostFor, LOCAL_HOST_ID, onHost, type Host } from "@/lib/hosts";
import { isLifecycleOpActive } from "@/lib/docker/lifecycle-ops";
import { leaveNodeListSoon } from "@/lib/nodes/leave-list";
import { isHostReachable } from "@/lib/nodes/server-guards";
import {
  reconcileStatus,
  type ContainerObservation,
  type StatusPatch,
} from "@/lib/docker/server-state";

export { isContainerNotFound };

/**
 * Asks the host about a container. Only a definite "no such container" counts
 * as missing: a host that cannot be reached, or an inspect that failed for
 * any other reason, is reported as unavailable so the caller leaves the
 * stored status alone.
 */
export async function observeContainer(
  containerId: string | null | undefined,
  host: Host = getLocalHost(),
): Promise<ContainerObservation> {
  if (!containerId) return { kind: "missing" };
  try {
    const found = await host.containers.inspect(containerId);
    if (!found) return { kind: "missing" };
    if (!found.state) return { kind: "unavailable" };
    return {
      kind: "present",
      running: found.state.running,
      exitCode: found.state.exitCode,
      oomKilled: found.state.oomKilled,
      state: found.state.status,
      startedAt: found.state.startedAt,
    };
  } catch (err) {
    return isContainerNotFound(err) ? { kind: "missing" } : { kind: "unavailable" };
  }
}

/**
 * Stores a patch only if the server still looks the way it did when it was
 * read. A start or stop that claimed the server in the meantime wins. A
 * server it puts in error is off its node's start list at once (#121).
 */
async function applyPatch(server: IServer, patch: StatusPatch): Promise<void> {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, 1> = {};

  if (patch.status) $set.status = patch.status;
  if (patch.containerStatus === null) $unset.containerStatus = 1;
  else if (patch.containerStatus !== undefined) $set.containerStatus = patch.containerStatus;
  if (patch.clearContainer) $unset.containerId = 1;

  const update: Record<string, unknown> = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  if (!Object.keys(update).length) return;

  const stored = await ServerModel.updateOne(
    {
      _id: server._id,
      status: server.status,
      containerId: server.containerId ?? null,
    },
    update,
  );
  if (patch.status === "error" && stored.modifiedCount) leaveNodeListSoon(server);
}

async function reconcileServer(server: IServer): Promise<ContainerObservation> {
  const serverId = server._id.toString();

  // The running operation owns the status; no need to ask Docker.
  if (isLifecycleOpActive(serverId)) return { kind: "unavailable" };

  // A node that cannot be reached says nothing about its servers: they keep
  // the status they had until it connects again (and is compared whole).
  if (!isHostReachable(server)) return { kind: "unavailable" };

  let host: Host;
  try {
    host = hostFor(server);
  } catch {
    // A host this panel does not know cannot be asked.
    return { kind: "unavailable" };
  }

  const observed = await observeContainer(server.containerId, host);
  const patch = reconcileStatus(
    {
      status: server.status,
      hasContainerId: !!server.containerId,
      operationActive: isLifecycleOpActive(serverId),
    },
    observed,
  );
  if (patch) await applyPatch(server, patch);
  return observed;
}

/**
 * Brings one server's stored status in line with its container and returns
 * what Docker reported.
 */
export async function syncServerStatus(
  serverId: string,
): Promise<ContainerObservation | null> {
  await connectDB();
  const server = await ServerModel.findById(serverId).lean<IServer>();
  if (!server) return null;
  return reconcileServer(server);
}

/**
 * Brings every server in line with Docker. Run at boot (events were missed
 * while the panel was down, and operations it was running are gone) and
 * periodically as a safety net for anything the event stream did not deliver.
 */
export async function syncAllServerStatuses(): Promise<void> {
  await connectDB();

  const servers = await ServerModel.find({
    $or: [
      { status: { $ne: "stopped" } },
      { containerId: { $exists: true, $ne: null } },
    ],
  }).lean<IServer[]>();

  for (const server of servers) {
    try {
      await reconcileServer(server);
    } catch (err) {
      console.warn(`[status-sync] Could not sync server ${server._id}:`, err);
    }
  }

  await adoptOrphanedContainers();
}

/**
 * The same for the servers of one host: a node whose runner connected anew
 * is compared whole (design 6.10), whatever happened while it was away.
 */
export async function syncHostServerStatuses(hostId: string): Promise<void> {
  await connectDB();
  const servers = await ServerModel.find({
    ...onHost(hostId),
    $or: [{ status: { $ne: "stopped" } }, { containerId: { $exists: true, $ne: null } }],
  }).lean<IServer[]>();
  for (const server of servers) {
    try {
      await reconcileServer(server);
    } catch (err) {
      console.warn(`[status-sync] Could not sync server ${server._id}:`, err);
    }
  }
  await adoptOrphanedContainers(hostId);
}

/**
 * A running server container whose server has lost its container id (the
 * panel exited between starting the container and storing the id) is linked
 * up again, matched by the labels it was deployed with, among the servers of
 * the host it runs on.
 */
async function adoptOrphanedContainers(hostId: string = LOCAL_HOST_ID): Promise<void> {
  let containers: Awaited<ReturnType<Host["containers"]["listRunningServers"]>>;
  try {
    const host = hostId === LOCAL_HOST_ID ? getLocalHost() : hostFor({ host: hostId });
    containers = await host.containers.listRunningServers();
  } catch {
    return; // Docker unavailable — nothing to adopt right now
  }

  for (const container of containers) {
    const projectKey = container.labels["aethera.project"];
    const identifier = container.labels["aethera.identifier"];
    if (!projectKey || !identifier) continue;

    const server = await ServerModel.findOne({ projectKey, identifier, ...onHost(hostId) }).lean<IServer>();
    if (!server || server.containerId) continue;
    if (server.status !== "stopped" && server.status !== "error") continue;
    if (isLifecycleOpActive(server._id.toString())) continue;

    await ServerModel.updateOne(
      { _id: server._id, status: server.status, containerId: null },
      {
        $set: {
          status: "running",
          containerId: container.id,
          containerStatus: container.state,
        },
      },
    );
  }
}
