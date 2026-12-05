import { checkPortAvailable, listContainers } from "@pruefertit/docker-orchestrator";
import type { LocalHostDeps } from "./deps";
import { createOwnImageProbe, PROBE_NAME_PREFIX, publishProbe } from "./port-probe";
import type { HostPorts, PortCheck } from "../types";

/**
 * Is a port free on this host?
 *
 * Asked in this order:
 *
 *   1. Docker's container list: does a container publish the port? One call,
 *      and it can name the container.
 *   2. Docker itself, when this program runs in a container: can the port be
 *      published for a moment (see port-probe)? This is what also sees a
 *      program of the host that is not a container.
 *   3. A listen test in this process, when this program does not run in a
 *      container: there it shares the host's ports and sees them itself.
 *      Inside a container the test would see that container's ports only,
 *      so it is not used there.
 *
 * Between any check and the start of the container the port can still be
 * taken: this is a check, not a reservation.
 */
export function createLocalPorts(deps: LocalHostDeps): HostPorts {
  const ownImageProbe = createOwnImageProbe();
  const probe = () => deps.portProbe ?? ownImageProbe;

  // One probe at a time: two of them for the same port would find each
  // other's container on it.
  let queue: Promise<unknown> = Promise.resolve();
  function oneAfterTheOther<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work, work);
    queue = result.catch(() => {});
    return result;
  }

  return {
    async check(port, options): Promise<PortCheck> {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Not a port number");
      }

      let client: Awaited<ReturnType<LocalHostDeps["docker"]["getDockerClient"]>>;
      let containers: Awaited<ReturnType<typeof listContainers>>;
      try {
        client = await deps.docker.getDockerClient();
        containers = await listContainers(client, true);
      } catch (err) {
        // Docker cannot be asked at all. What this process can still see for
        // itself counts; everything else is not known.
        if (!(await checkPortAvailable(port))) return { status: "taken", by: "listener" };
        return {
          status: "unknown",
          reason: err instanceof Error ? err.message : "Docker could not be asked",
        };
      }

      const prefix = probe().namePrefix ?? PROBE_NAME_PREFIX;
      const publishing = containers.filter((c) =>
        (c.ports ?? []).some((p) => p.publicPort === port && p.type !== "udp"),
      );
      const holder = publishing.find(
        (c) =>
          c.id !== options?.ignoreContainerId &&
          // The probe of a check that is running right now holds the port
          // for a moment. It is not who has the port.
          !c.name.replace(/^\//, "").startsWith(prefix),
      );
      if (holder) return { status: "taken", by: "container", container: holder.name };

      // The server's own container publishes it: nothing else can have it,
      // and a probe would only run into that container.
      if (options?.ignoreContainerId && publishing.some((c) => c.id === options.ignoreContainerId)) {
        return { status: "free" };
      }

      let image: string | null;
      try {
        image = await probe().image(client);
      } catch (err) {
        return {
          status: "unknown",
          reason: err instanceof Error ? err.message : "Docker could not be asked",
        };
      }

      if (image === null) {
        return (await checkPortAvailable(port))
          ? { status: "free" }
          : { status: "taken", by: "listener" };
      }

      const usable = image;
      const answer = await oneAfterTheOther(() =>
        publishProbe(client, port, {
          image: usable,
          command: probe().command,
          namePrefix: prefix,
        }),
      );
      // Docker does not say who has it, only that it is not a container of
      // the list above: something of the host.
      return answer.status === "taken" ? { status: "taken", by: "listener" } : answer;
    },
  };
}
