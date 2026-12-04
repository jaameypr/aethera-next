import "server-only";

import os from "node:os";
import { connectDB } from "@/lib/db/connection";
import { ServerModel, type IServer } from "@/lib/db/models/server";
import { ProjectModel } from "@/lib/db/models/project";
import { getDockerClient } from "@/lib/docker/orchestrator";
import { syncAllServerStatuses } from "@/lib/docker/status-sync";
import { startServer } from "@/lib/services/server.service";

/**
 * A panel that comes up this soon after the host did was started by the host
 * booting. Later than that, the panel itself was restarted (an update, a
 * crash): servers that are stopped then were stopped on purpose.
 *
 * Inside a container `os.uptime()` is the host's uptime, not the container's.
 */
export const HOST_BOOT_WINDOW_SECONDS = 10 * 60;

/**
 * Starts the servers that are set to start with the host ("startOnBoot").
 *
 * Servers that were running when the host went down need no help: their
 * containers have a restart policy, so Docker brings them back. This is for
 * the ones that were stopped at that moment and are still wanted up.
 *
 * Does nothing unless the host has just booted.
 */
export async function startServersAfterHostBoot(
  uptimeSeconds: number = os.uptime(),
): Promise<void> {
  if (uptimeSeconds > HOST_BOOT_WINDOW_SECONDS) return;

  await connectDB();
  if (!(await ServerModel.exists({ startOnBoot: true }))) return;

  // Without Docker every start would fail and leave its server in "error".
  try {
    const docker = await getDockerClient();
    await docker.ping();
  } catch (err) {
    console.warn("[boot-start] Docker is not reachable: no server is started automatically", err);
    return;
  }

  // What Docker has brought back up by itself is "running" after this, even
  // if the shutdown left it stored as "stopped".
  await syncAllServerStatuses();

  const servers = await ServerModel.find({ startOnBoot: true, status: "stopped" })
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
      console.info(`[boot-start] Started server "${server.name}" (${serverId}) after host boot`);
    } catch (err) {
      console.warn(
        `[boot-start] Could not start server "${server.name}" (${serverId}) after host boot:`,
        err,
      );
    }
  }
}
