import "server-only";

import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ProjectModel } from "@/lib/db/models/project";
import { HOST_BOOT_WINDOW_SECONDS, hostJustBooted } from "@/host/rules/boot";
import { getLocalHost, onHost, LOCAL_HOST_ID } from "@/lib/hosts";
import { syncAllServerStatuses, syncHostServerStatuses } from "@/lib/docker/status-sync";
import { startServer } from "@/lib/services/server.service";

// How long after the host came up a start of the panel still counts as part
// of the host's boot. The rule is host code: a host acting on its own uses it too.
export { HOST_BOOT_WINDOW_SECONDS };

/**
 * Starts the servers that are set to start with the host ("startOnBoot").
 *
 * Servers that were running when the host went down need no help: their
 * containers have a restart policy, so Docker brings them back. This is for
 * the ones that were stopped at that moment and are still wanted up.
 *
 * Does nothing unless the host has just booted.
 */
export async function startServersAfterHostBoot(uptimeSeconds?: number): Promise<void> {
  const host = getLocalHost();
  if (!hostJustBooted(uptimeSeconds ?? (await host.system.uptimeSeconds()))) return;

  await connectDB();
  // The servers of this machine: a node starts its own (see startServersAfterNodeBoot).
  if (!(await ServerModel.exists({ startOnBoot: true, ...onHost(LOCAL_HOST_ID) }))) return;

  // Without Docker every start would fail and leave its server in "error".
  try {
    await host.system.ping();
  } catch (err) {
    console.warn("[boot-start] Docker is not reachable: no server is started automatically", err);
    return;
  }

  // What Docker has brought back up by itself is "running" after this, even
  // if the shutdown left it stored as "stopped".
  await syncAllServerStatuses();

  await startStopped(LOCAL_HOST_ID, "host boot");
}

/**
 * After a node booted (its runner reported it): the servers of that node set
 * to start with the host that are still stopped once the node was compared.
 * The runner has started those it had a container for; these are the others.
 */
export async function startServersAfterNodeBoot(nodeId: string): Promise<void> {
  await syncHostServerStatuses(nodeId);
  await startStopped(nodeId, "node boot");
}

async function startStopped(hostId: string, what: string): Promise<void> {
  // A server on its way to another host is the move's to start (server-move.service).
  const servers = await ServerModel.find({ startOnBoot: true, status: "stopped", move: null, ...onHost(hostId) })
    .sort({ createdAt: 1 })
    .select("name projectKey")
    .lean<Pick<IServer, "_id" | "name" | "projectKey">[]>();

  // One at a time: a modded server takes a lot of CPU and disk while it
  // loads, and the host is busy enough right after a boot.
  for (const server of servers) {
    const serverId = server._id.toString();
    try {
      // The start is recorded in the project's activity log, which needs a
      // user: the project's owner stands in for "the panel".
      const project = await ProjectModel.findOne({ key: server.projectKey })
        .select("owner")
        .lean();
      if (!project) throw new Error(`project "${server.projectKey}" does not exist`);

      await startServer(serverId, project.owner.toString());
      console.info(`[boot-start] Started server "${server.name}" (${serverId}) after ${what}`);
    } catch (err) {
      console.warn(
        `[boot-start] Could not start server "${server.name}" (${serverId}) after ${what}:`,
        err,
      );
    }
  }
}
