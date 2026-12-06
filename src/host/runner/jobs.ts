import { HostError } from "../errors";
import type { Host, ServerRef } from "../types";

/**
 * The backup jobs a runner has under way, by server: a restore writes into
 * the folder the game uses, so while one runs into a server, nothing
 * creates, deploys or starts that server's container on this node, whoever
 * asks (the panel's order, the runner's own start after a boot or a crash).
 * A job goes on when the panel cannot be reached; the panel asks which run
 * (`backups.running`) before it gives a server free again.
 */

export const BEING_RESTORED = "A backup is being restored into this server on the node; it cannot be started until the restore has ended";

type Kind = "restore" | "create";

interface Running {
  kind: Kind;
  serverId: string;
}

const keyOf = (projectKey: string, identifier: string) => `${projectKey}\u0000${identifier}`;

export class RunningJobs {
  private readonly running = new Map<number, Running & { key: string }>();
  private next = 0;

  /** A job begins for `server`; the function returned says it has ended. */
  begin(kind: Kind, server: unknown): () => void {
    const ref = server as Partial<ServerRef> | null;
    // A reference the guard would refuse names no server: nothing to hold.
    if (!ref || typeof ref.id !== "string" || typeof ref.projectKey !== "string" || typeof ref.identifier !== "string") {
      return () => {};
    }
    const id = this.next++;
    this.running.set(id, { kind, serverId: ref.id, key: keyOf(ref.projectKey, ref.identifier) });
    return () => this.running.delete(id);
  }

  /** Whether a backup is being restored into the server of this folder. */
  restoring(projectKey: string, identifier: string): boolean {
    const key = keyOf(projectKey, identifier);
    for (const job of this.running.values()) if (job.kind === "restore" && job.key === key) return true;
    return false;
  }

  /** The ids of the servers a job runs for, by kind. */
  list(): { restores: string[]; creates: string[] } {
    const of = (kind: Kind) => [...new Set([...this.running.values()].filter((j) => j.kind === kind).map((j) => j.serverId))];
    return { restores: of("restore"), creates: of("create") };
  }
}

function refuseIfRestoring(jobs: RunningJobs, projectKey: unknown, identifier: unknown): void {
  if (typeof projectKey === "string" && typeof identifier === "string" && jobs.restoring(projectKey, identifier)) {
    throw new HostError("REFUSED", BEING_RESTORED);
  }
}

/**
 * The node's host, with its backup jobs counted in `jobs` and its server
 * containers held back while a backup is restored into them.
 */
export function trackJobs(host: Host, jobs: RunningJobs): Host {
  const c = host.containers;
  const b = host.backups;
  async function during<T>(kind: Kind, server: unknown, work: () => Promise<T>): Promise<T> {
    const end = jobs.begin(kind, server);
    try {
      return await work();
    } finally {
      end();
    }
  }
  return {
    ...host,
    containers: {
      ...c,
      deploy: async (server, spec) => {
        refuseIfRestoring(jobs, server?.projectKey, server?.identifier);
        return c.deploy(server, spec);
      },
      start: async (containerId) => {
        // The container says whose it is; one the host does not know is the host's to refuse.
        const found = await c.inspect(containerId);
        refuseIfRestoring(jobs, found?.labels?.["aethera.project"], found?.labels?.["aethera.identifier"]);
        return c.start(containerId);
      },
    },
    backups: {
      ...b,
      create: (server, options) => during("create", server, () => b.create(server, options)),
      restore: (server, location, components) => during("restore", server, () => b.restore(server, location, components)),
      runJob: (job, sink) => {
        const kind: Kind | null = job?.type === "backup:restore" ? "restore" : job?.type === "backup:create" ? "create" : null;
        if (!kind) return b.runJob(job, sink);
        return during(kind, (job as { server?: unknown }).server, () => b.runJob(job, sink));
      },
    },
  };
}
