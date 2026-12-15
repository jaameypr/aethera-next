import os from "node:os";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isContainerNotFound } from "../errors";
import type { DockerClient } from "./docker-client";
import { saysPortInUse, type PortProtocol } from "../rules/ports";

/**
 * Asking Docker to publish a port for a moment.
 *
 * A program in a container cannot tell by listening whether a port of the
 * host is free: it sees its own container's ports and nothing else. Docker's
 * container list sees the containers, but no other program of the host. What
 * does see both is the thing the start of a server does: publish the port.
 * So a throwaway container is started with the port published and nothing
 * else, and whether that start works is the answer.
 *
 * The container needs an image that is on the host already, because nothing
 * is to be pulled for a check. The one image that is certainly there is the
 * image of the container this program runs in.
 */

/** What the name of a probe's container starts with. */
export const PROBE_NAME_PREFIX = "aethera-port-probe-";

/** The label every probe's container carries (its value: the port it probes). */
export const PROBE_LABEL = "aethera.port-probe";

/**
 * The names of the probes this process made whose check has not ended: a
 * sweep for left-over probes leaves them alone. On globalThis, so copies of
 * this module in several bundles of one process share it.
 */
const probing = ((globalThis as typeof globalThis & { __aetheraProbing?: Set<string> }).__aetheraProbing ??=
  new Set<string>());

/** Ends at once, in any image that has this program's runtime. */
const DEFAULT_COMMAND: readonly string[] = ["node", "-e", "0"];

/** A start takes well under a second. After this long, Docker is not answering. */
const DEFAULT_TIMEOUT_MS = 20_000;

/** How long a single Docker call of the port check may take. */
export const DOCKER_CALL_MS = 5_000;

/** `work`, or a rejection once `ms` have passed without an answer. */
export function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms);
    timer.unref?.();
  });
  work.catch(() => {});
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}


export interface PortProbe {
  /**
   * An image that is on this host already, or null when there is none to
   * use: then no port is probed. Fails when that could not be found out.
   */
  image(docker: DockerClient): Promise<string | null>;
  /** What the probe's container runs. It must end at once. */
  command?: readonly string[];
  /** What the name of the probe's container starts with. */
  namePrefix?: string;
}

export type ProbeAnswer =
  | { status: "free" }
  | { status: "taken" }
  /** The probe itself failed. Says nothing about the port. */
  | { status: "unknown"; reason: string };

export interface ProbeOptions {
  image: string;
  command?: readonly string[];
  namePrefix?: string;
  timeoutMs?: number;
  /** What the port is published over; TCP when not said. */
  protocol?: PortProtocol;
}

function errorText(err: unknown): string {
  const e = err as { json?: { message?: unknown }; message?: unknown } | null;
  if (typeof e?.json?.message === "string" && e.json.message) return e.json.message;
  if (typeof e?.message === "string" && e.message) return e.message;
  return "Docker could not be asked";
}

/**
 * Starts a container that publishes the port and does nothing, and says
 * whether Docker could publish it. The container is gone when this returns.
 */
export async function publishProbe(
  docker: DockerClient,
  port: number,
  options: ProbeOptions,
): Promise<ProbeAnswer> {
  const name = `${options.namePrefix ?? PROBE_NAME_PREFIX}${port}-${randomBytes(4).toString("hex")}`;
  const key = `${port}/${options.protocol ?? "tcp"}`;

  type Probe = Awaited<ReturnType<DockerClient["createContainer"]>>;
  let container: Probe | undefined;
  /** Known as soon as the start has answered, whatever happens afterwards. */
  let answer: ProbeAnswer | undefined;

  const discard = async () => {
    // Docker removes it by itself, also after a failed start. This is for
    // the case that it did not. A Docker that does not answer does not hold
    // up the check's answer.
    if (!container) return;
    await within(container.remove({ force: true }), DOCKER_CALL_MS, "Docker").catch(() => {});
  };

  probing.add(name);
  const work = (async (): Promise<ProbeAnswer> => {
    try {
      container = await docker.createContainer({
        name,
        Image: options.image,
        // Not the image's own program: nothing of it is to run.
        Entrypoint: [...(options.command ?? DEFAULT_COMMAND)],
        Cmd: [],
        // Nothing of this program's settings.
        Env: [],
        Labels: { [PROBE_LABEL]: String(port) },
        ExposedPorts: { [key]: {} },
        HostConfig: {
          // The same as a server's container: the host's port of this number.
          PortBindings: { [key]: [{ HostPort: String(port) }] },
          NetworkMode: "bridge",
          AutoRemove: true,
          RestartPolicy: { Name: "no" },
          // No folder is mounted, and the container may do nothing.
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges"],
          ReadonlyRootfs: true,
        },
      });
    } catch (err) {
      return (answer = { status: "unknown", reason: errorText(err) });
    }

    try {
      await container.start();
    } catch (err) {
      const text = errorText(err);
      answer = saysPortInUse(text)
        ? { status: "taken" }
        : { status: "unknown", reason: text };
      await discard();
      return answer;
    }

    answer = { status: "free" };
    // The port is held until the container is gone. Wait for that, so the
    // next check, or the start of the server itself, does not run into it.
    try {
      await container.wait({ condition: "removed" });
    } catch (err) {
      if (!isContainerNotFound(err)) await discard();
    }
    return answer;
  })();
  // Its container is this check's until the work has ended, also past the
  // time limit: only then may a sweep take it for left over.
  void work.then(
    () => probing.delete(name),
    () => probing.delete(name),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
  });

  try {
    const first = await Promise.race([work, tooLate]);
    if (first !== "late") return first;

    void work.catch(() => {});
    await discard();
    return answer ?? { status: "unknown", reason: "Docker did not answer the port check in time" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Removes the probes' containers a check left on this host, and returns how
 * many. A probe is removed by Docker once it ends; one is left when the
 * program stopped between making its container and starting it (a crash, a
 * restart), and the name stays taken by it. Only a container with the
 * probe's label and a name of `namePrefix` is removed, never one of a check
 * of this process that has not ended. Run when the panel and a runner start.
 */
export async function removeLeftoverProbes(
  docker: DockerClient,
  namePrefix: string = PROBE_NAME_PREFIX,
): Promise<number> {
  type Listed = { Id: string; Names?: string[]; Labels?: Record<string, string> };
  const listing: Promise<Listed[]> = docker.listContainers({ all: true, filters: { label: [PROBE_LABEL] } });
  const listed = await within(listing, DOCKER_CALL_MS, "Docker");
  let removed = 0;
  for (const found of listed) {
    const name = (found.Names ?? []).map((n) => n.replace(/^\//, "")).find((n) => n.startsWith(namePrefix));
    // Docker filtered by the label already; asked again, in case it did not.
    if (!name || probing.has(name) || !Object.hasOwn(found.Labels ?? {}, PROBE_LABEL)) continue;
    try {
      await within(docker.getContainer(found.Id).remove({ force: true }), DOCKER_CALL_MS, "Docker");
      removed++;
    } catch (err) {
      // Gone meanwhile (Docker removed it, as it does once one ends).
      if (isContainerNotFound(err)) continue;
      console.warn(`[ports] The left-over port probe ${name} could not be removed: ${errorText(err)}`);
    }
  }
  return removed;
}

/** What tells a program which container it runs in. */
export interface SelfSources {
  /** The content of /proc/self/mountinfo, or null where there is none. */
  mountinfo: string | null;
  hostname: string;
}

/**
 * The ids this program's container may have, most certain first. None when
 * nothing points to a container.
 *
 * Docker mounts three files of its own into every container (resolv.conf,
 * hostname, hosts) from a folder named after the container's full id. And it
 * sets the host name to the first twelve characters of the id, unless told
 * otherwise.
 */
export function containerIdCandidates(sources: SelfSources): string[] {
  const candidates: string[] = [];
  for (const match of (sources.mountinfo ?? "").matchAll(/\/containers\/([0-9a-f]{64})\//g)) {
    if (!candidates.includes(match[1])) candidates.push(match[1]);
  }
  if (
    /^[0-9a-f]{12,64}$/.test(sources.hostname) &&
    !candidates.some((id) => id.startsWith(sources.hostname))
  ) {
    candidates.push(sources.hostname);
  }
  return candidates;
}

/**
 * The image of the container this program runs in, or null when it runs in
 * none that this Docker knows. Fails when Docker could not be asked.
 */
export async function ownImage(docker: DockerClient, sources: SelfSources): Promise<string | null> {
  for (const candidate of containerIdCandidates(sources)) {
    let data: { Id?: unknown; Image?: unknown };
    try {
      data = await docker.getContainer(candidate).inspect();
    } catch (err) {
      if (isContainerNotFound(err)) continue;
      throw err;
    }
    // Docker also finds a container by its name. Only the one whose id this
    // is counts: another container's image is not this program's to run.
    if (typeof data?.Id !== "string" || !data.Id.startsWith(candidate)) continue;
    if (typeof data.Image === "string" && data.Image) return data.Image;
  }
  return null;
}

async function readSelfSources(): Promise<SelfSources> {
  const mountinfo = await readFile("/proc/self/mountinfo", "utf-8").catch(() => null);
  return { mountinfo, hostname: os.hostname() };
}

/**
 * The probe a host uses when it is given none: with the image of the
 * container this program runs in. Outside a container there is no such
 * image, and no probe.
 */
export function createOwnImageProbe(
  sources: () => Promise<SelfSources> = readSelfSources,
): PortProbe {
  // Which container a program runs in does not change while it runs.
  let known: { image: string | null } | undefined;

  return {
    async image(docker) {
      if (!known) known = { image: await ownImage(docker, await sources()) };
      return known.image;
    },
  };
}
