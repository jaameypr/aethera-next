import dgram from "node:dgram";
import { checkPortAvailable, listContainers } from "@pruefertit/docker-orchestrator";
import type { LocalHostDeps } from "./deps";
import {
  createOwnImageProbe,
  DOCKER_CALL_MS,
  PROBE_NAME_PREFIX,
  publishProbe,
  removeLeftoverProbes,
  within,
} from "./port-probe";
import type { PortProtocol } from "../rules/ports";
import type { HostPorts, PortCheck } from "../types";

/** The ports of this machine: the check, and the cleanup of the probes a check left. */
export interface LocalPorts extends HostPorts {
  /**
   * Removes the probes' containers a check left on this machine (see
   * removeLeftoverProbes) and says how many. For the program's start.
   */
  removeLeftovers(): Promise<number>;
}

/**
 * Is a port free on this host, over TCP or over UDP?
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
 * A quick check (the create page's, while the user types) stops after step
 * 1: it starts no container, and a port nothing in the list has is "unknown".
 *
 * Every Docker call has a time limit (DOCKER_CALL_MS); a Docker that does not
 * answer makes the answer "unknown", which blocks nothing. Probes run one
 * after the other, and at most MAX_PROBES_WAITING wait: beyond that the
 * answer is "unknown" too.
 *
 * Between any check and the start of the container the port can still be
 * taken by something of the host: this is a check, not a reservation. (Among
 * its own servers the panel reserves each port; the host does not.)
 *
 * A probe whose program stopped before Docker removed it is left over; the
 * program's start removes such probes (removeLeftovers).
 */
const MAX_PROBES_WAITING = 8;

/**
 * Whether something of what this process sees has the port: it takes the port
 * for a moment, as a server's container would.
 */
async function askedHere(port: number, protocol: PortProtocol): Promise<PortCheck> {
  const taken: PortCheck = { status: "taken", by: "listener" };
  if (protocol === "tcp") return (await checkPortAvailable(port)) ? { status: "free" } : taken;
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", (err: NodeJS.ErrnoException) => {
      socket.close();
      // Any other failure (no right to a low port) is this process's own.
      resolve(err.code === "EADDRINUSE" ? taken : { status: "unknown", reason: err.message });
    });
    socket.bind({ port, address: "0.0.0.0", exclusive: true }, () => socket.close(() => resolve({ status: "free" })));
  });
}

/**
 * One queue of probes per process. Next.js can bundle the host code into
 * several server chunks, each building a host of its own: on globalThis they
 * still share the queue, so their probes never meet on a port.
 */
interface ProbeQueue {
  tail: Promise<unknown>;
  waiting: number;
}
const shared = globalThis as typeof globalThis & { __aetheraPortProbeQueue?: ProbeQueue };
const probeQueue: ProbeQueue = (shared.__aetheraPortProbeQueue ??= {
  tail: Promise.resolve(),
  waiting: 0,
});
export function createLocalPorts(deps: LocalHostDeps): LocalPorts {
  const ownImageProbe = createOwnImageProbe();
  const probe = () => deps.portProbe ?? ownImageProbe;

  // One probe at a time: two of them for the same port would find each
  // other's container on it.
  function oneAfterTheOther<T>(work: () => Promise<T>): Promise<T> {
    const result = probeQueue.tail.then(work, work);
    probeQueue.tail = result.catch(() => {});
    return result;
  }

  return {
    async removeLeftovers() {
      const client = await within(deps.docker.getDockerClient(), DOCKER_CALL_MS, "Docker");
      return removeLeftoverProbes(client, probe().namePrefix ?? PROBE_NAME_PREFIX);
    },

    async check(port, options): Promise<PortCheck> {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Not a port number");
      }
      const protocol = options?.protocol ?? "tcp";
      if (protocol !== "tcp" && protocol !== "udp") throw new Error("Not a port's protocol");

      let client: Awaited<ReturnType<LocalHostDeps["docker"]["getDockerClient"]>>;
      let containers: Awaited<ReturnType<typeof listContainers>>;
      try {
        client = await within(deps.docker.getDockerClient(), DOCKER_CALL_MS, "Docker");
        containers = await within(listContainers(client, true), DOCKER_CALL_MS, "Docker");
      } catch (err) {
        const reason = err instanceof Error ? err.message : "Docker could not be asked";
        if (options?.quick) return { status: "unknown", reason };
        // Docker cannot be asked at all. What this process can still see for
        // itself counts; everything else is not known.
        const here = await askedHere(port, protocol);
        if (here.status === "taken") return here;
        return { status: "unknown", reason };
      }

      const prefix = probe().namePrefix ?? PROBE_NAME_PREFIX;
      const publishing = containers.filter((c) =>
        (c.ports ?? []).some((p) => p.publicPort === port && (p.type === "udp") === (protocol === "udp")),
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

      if (options?.quick) {
        return { status: "unknown", reason: "Only Docker's list of containers was asked" };
      }

      let image: string | null;
      try {
        image = await within(probe().image(client), DOCKER_CALL_MS, "Docker");
      } catch (err) {
        return {
          status: "unknown",
          reason: err instanceof Error ? err.message : "Docker could not be asked",
        };
      }

      if (image === null) return askedHere(port, protocol);

      if (probeQueue.waiting >= MAX_PROBES_WAITING) {
        return { status: "unknown", reason: "Too many port checks at once" };
      }
      const usable = image;
      probeQueue.waiting++;
      let answer;
      try {
        answer = await oneAfterTheOther(() =>
          publishProbe(client, port, {
            image: usable,
            command: probe().command,
            namePrefix: prefix,
            protocol,
          }),
        );
      } finally {
        probeQueue.waiting--;
      }
      // Docker does not say who has it, only that it is not a container of
      // the list above: something of the host.
      return answer.status === "taken" ? { status: "taken", by: "listener" } : answer;
    },
  };
}
