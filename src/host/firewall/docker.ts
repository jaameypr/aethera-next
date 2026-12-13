import type { DockerClient } from "../local/docker-client";
import { createRoutingDocker, type RoutingDocker } from "../routing/docker";
import type { FirewallContainer } from "./ports";

/** The only Docker surface of src/host/firewall/*. */
export interface FirewallDocker {
  /** Each container with an `aethera.type` label, running or not, as its configuration publishes its ports. */
  listAethera(): Promise<FirewallContainer[]>;
  events: RoutingDocker["events"];
}

function notFound(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 404;
}

type PortBindings = Record<string, { HostIp?: string; HostPort?: string }[] | null> | null | undefined;

/** HostConfig.PortBindings (`"<port>/<proto>": [{ HostIp, HostPort }] | null`), one entry a binding. */
function bindingsOf(portBindings: PortBindings): FirewallContainer["bindings"] {
  const bindings: FirewallContainer["bindings"] = [];
  for (const [key, list] of Object.entries(portBindings ?? {})) {
    const [port, proto = "tcp"] = key.split("/");
    for (const one of list ?? []) {
      bindings.push({ containerPort: Number(port), proto, hostIp: String(one?.HostIp ?? ""), hostPort: String(one?.HostPort ?? "") });
    }
  }
  return bindings;
}

export function createFirewallDocker(client: DockerClient): FirewallDocker {
  return {
    async listAethera() {
      const listed = await client.listContainers({ all: true, filters: { label: ["aethera.type"] } });
      const found: FirewallContainer[] = [];
      for (const { Id } of listed as { Id: string }[]) {
        let info;
        try {
          info = await client.getContainer(Id).inspect();
        } catch (err) {
          // Gone between the list and the inspect: its event brings a refresh of its own.
          if (notFound(err)) continue;
          throw err;
        }
        found.push({
          name: String(info.Name ?? "").replace(/^\//, ""),
          labels: (info.Config?.Labels ?? {}) as Record<string, string>,
          env: (info.Config?.Env ?? []) as string[],
          bindings: bindingsOf(info.HostConfig?.PortBindings as PortBindings),
        });
      }
      return found;
    },
    events: createRoutingDocker(client).events,
  };
}
