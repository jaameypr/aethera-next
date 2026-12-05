import { checkPortAvailable, listContainers } from "@pruefertit/docker-orchestrator";
import type { LocalHostDeps } from "./deps";
import type { HostPorts, PortCheck } from "../types";

/**
 * Is a port free on this host?
 *
 * Two questions, because neither answers alone:
 *
 *   - Docker's container list: does a container publish the port? This is
 *     what sees the other servers and anything else run through Docker.
 *   - A listen test in this process: can the port be bound here? Run inside
 *     a container it sees only that container's own ports, so it is the
 *     smaller check, kept for what it does catch.
 *
 * Neither sees a process of the host that is not a container and not in this
 * program's network namespace. And between any check and the start of the
 * container the port can still be taken: this is a check, not a reservation.
 */
export function createLocalPorts(deps: LocalHostDeps): HostPorts {
  return {
    async check(port, options): Promise<PortCheck> {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Not a port number");
      }

      let unknown: string | null = null;
      try {
        const containers = await listContainers(await deps.docker.getDockerClient(), true);
        const holder = containers.find(
          (c) =>
            c.id !== options?.ignoreContainerId &&
            (c.ports ?? []).some((p) => p.publicPort === port && p.type !== "udp"),
        );
        if (holder) return { status: "taken", by: "container", container: holder.name };
      } catch (err) {
        unknown = err instanceof Error ? err.message : "Docker could not be asked";
      }

      if (!(await checkPortAvailable(port))) return { status: "taken", by: "listener" };

      return unknown === null ? { status: "free" } : { status: "unknown", reason: unknown };
    },
  };
}
