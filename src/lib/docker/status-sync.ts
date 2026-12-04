import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { getDockerClient } from "@/lib/docker/orchestrator";
import { isLifecycleOpActive } from "@/lib/docker/lifecycle-ops";
import {
  reconcileStatus,
  type ContainerObservation,
  type StatusPatch,
} from "@/lib/docker/server-state";

/** True for "this container does not exist", false for every other failure. */
export function isContainerNotFound(err: unknown): boolean {
  const e = err as {
    statusCode?: number;
    code?: string;
    cause?: { statusCode?: number };
  } | null;
  return (
    e?.statusCode === 404 ||
    e?.cause?.statusCode === 404 ||
    e?.code === "CONTAINER_NOT_FOUND"
  );
}

/**
 * Asks Docker about a container. Only a definite "no such container" counts
 * as missing: a daemon that cannot be reached, or an inspect that failed for
 * any other reason, is reported as unavailable so the caller leaves the
 * stored status alone.
 */
export async function observeContainer(
  containerId: string | null | undefined,
): Promise<ContainerObservation> {
  if (!containerId) return { kind: "missing" };
  try {
    const docker = await getDockerClient();
    const data = await docker.getContainer(containerId).inspect();
    const state = data.State;
    return {
      kind: "present",
      running: !!state.Running,
      exitCode: state.ExitCode ?? 0,
      oomKilled: !!state.OOMKilled,
      state: state.Status ?? (state.Running ? "running" : "exited"),
      startedAt: state.StartedAt,
    };
  } catch (err) {
    return isContainerNotFound(err) ? { kind: "missing" } : { kind: "unavailable" };
  }
}

/**
 * Stores a patch only if the server still looks the way it did when it was
 * read. A start or stop that claimed the server in the meantime wins.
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

  await ServerModel.updateOne(
    {
      _id: server._id,
      status: server.status,
      containerId: server.containerId ?? null,
    },
    update,
  );
}

async function reconcileServer(server: IServer): Promise<ContainerObservation> {
  const serverId = server._id.toString();

  // The running operation owns the status; no need to ask Docker.
  if (isLifecycleOpActive(serverId)) return { kind: "unavailable" };

  const observed = await observeContainer(server.containerId);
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
 * A running server container whose server has lost its container id (the
 * panel exited between starting the container and storing the id) is linked
 * up again, matched by the labels it was deployed with.
 */
async function adoptOrphanedContainers(): Promise<void> {
  let containers: { Id: string; State: string; Labels?: Record<string, string> }[];
  try {
    const docker = await getDockerClient();
    containers = await docker.listContainers({
      filters: JSON.stringify({
        label: ["aethera.identifier"],
        status: ["running"],
      }),
    });
  } catch {
    return; // Docker unavailable — nothing to adopt right now
  }

  for (const container of containers) {
    const projectKey = container.Labels?.["aethera.project"];
    const identifier = container.Labels?.["aethera.identifier"];
    if (!projectKey || !identifier) continue;

    const server = await ServerModel.findOne({ projectKey, identifier }).lean<IServer>();
    if (!server || server.containerId) continue;
    if (server.status !== "stopped" && server.status !== "error") continue;
    if (isLifecycleOpActive(server._id.toString())) continue;

    await ServerModel.updateOne(
      { _id: server._id, status: server.status, containerId: null },
      {
        $set: {
          status: "running",
          containerId: container.Id,
          containerStatus: container.State,
        },
      },
    );
  }
}
