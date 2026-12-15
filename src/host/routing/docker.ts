import { isIPv4 } from "node:net";
import { pullImage } from "@pruefertit/docker-orchestrator";
import type { DockerClient } from "../local/docker-client";

/** A container as the routing code sees it. */
export interface RoutedContainer {
  id: string;
  name: string;
  running: boolean;
  status: string;
  startedAt: string | null;
  image: string;
  labels: Record<string, string>;
  env: string[];
  networks: Record<string, { ip: string }>;
  /** Its binds as made (HostConfig.Binds): which folder of the host it reads. */
  binds: string[];
}

export interface RoutingNetwork {
  name: string;
  labels: Record<string, string>;
  subnets: string[];
}

/** The only Docker surface of src/host/routing/*. */
export interface RoutingDocker {
  inspectContainer(name: string): Promise<RoutedContainer | null>;
  listNetworks(): Promise<RoutingNetwork[]>;
  /** The machine's own IPv4 address on Docker's default bridge (docker0); null where Docker has none. */
  bridgeGateway(): Promise<string | null>;
  createNetwork(o: {
    name: string;
    labels: Record<string, string>;
    subnet?: string;
    gateway?: string;
    ipRange?: string;
    /** The name of its interface on the machine; Docker's own (br-<id>) without one. */
    bridge?: string;
  }): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  /** `container`: a name or an id; the router is put on a network by the id it was checked under. */
  connect(network: string, container: string, o?: { ip?: string; gwPriority?: number }): Promise<void>;
  disconnect(network: string, container: string): Promise<void>;
  /** Names, running or not (docker ps -a --filter network=). */
  containersOn(network: string): Promise<string[]>;
  /** Returns the new container's id. */
  createContainer(name: string, body: Record<string, unknown>): Promise<string>;
  /**
   * `ref`: a name or an id. The router is started, removed and signalled by
   * the id it was checked (or made) under, so a container put under its name
   * in the meantime is never the one acted on.
   */
  start(ref: string): Promise<void>;
  remove(ref: string): Promise<void>;
  kill(ref: string, signal: "HUP"): Promise<void>;
  hasImage(image: string): Promise<boolean>;
  pull(image: string): Promise<void>;
  version(): Promise<string>;
  logs(name: string, tail: number): Promise<string[]>;
  /**
   * Follows the create and destroy events of containers; returns the
   * unsubscribe function. `onOpen` is told each time the stream is open: the
   * first time, and after each time it ended (a Docker restart) and was opened
   * again, since what came while it was closed gave no event.
   */
  events(
    onEvent: (e: { action: "create" | "destroy"; labels: Record<string, string> }) => void,
    onOpen?: () => void,
  ): () => void;
}

/** The pause before Docker's event stream is opened again after it ended or could not be opened. */
const EVENTS_AGAIN_MS = 5_000;

function notFound(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 404;
}

/** Whether an address can be a bridge's own: IPv4, and neither this machine's loopback, link-local nor "any". */
export function isBridgeAddress(address: string): boolean {
  return isIPv4(address) && !/^(0|127|169\.254|22[4-9]|2[3-5][0-9])\./.test(address);
}

/** Docker's log stream: 8-byte frames (type, 3 zero bytes, length), or plain text for a tty. */
function logLines(buffer: Buffer): string[] {
  let text = "";
  let at = 0;
  const framed = buffer.length >= 8 && buffer[1] === 0 && buffer[2] === 0 && buffer[3] === 0 && buffer[0] <= 2;
  if (framed) {
    while (at + 8 <= buffer.length) {
      const size = buffer.readUInt32BE(at + 4);
      text += buffer.subarray(at + 8, at + 8 + size).toString("utf-8");
      at += 8 + size;
    }
  } else {
    text = buffer.toString("utf-8");
  }
  return text.split(/\r?\n/).filter((line) => line.length > 0);
}

export function createRoutingDocker(client: DockerClient): RoutingDocker {
  return {
    async inspectContainer(name) {
      try {
        const info = await client.getContainer(name).inspect();
        const networks: Record<string, { ip: string }> = {};
        for (const [net, one] of Object.entries(info.NetworkSettings?.Networks ?? {})) {
          networks[net] = { ip: (one as { IPAddress?: string }).IPAddress ?? "" };
        }
        return {
          id: info.Id,
          name: String(info.Name ?? name).replace(/^\//, ""),
          running: !!info.State?.Running,
          status: String(info.State?.Status ?? ""),
          startedAt: info.State?.StartedAt && !String(info.State.StartedAt).startsWith("0001") ? String(info.State.StartedAt) : null,
          image: String(info.Config?.Image ?? ""),
          labels: (info.Config?.Labels ?? {}) as Record<string, string>,
          env: (info.Config?.Env ?? []) as string[],
          networks,
          binds: ((info.HostConfig?.Binds ?? []) as unknown[]).map(String),
        };
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    async listNetworks() {
      const all = await client.listNetworks();
      return all.map((one: { Name: string; Labels?: Record<string, string>; IPAM?: { Config?: { Subnet?: string }[] } }) => ({
        name: String(one.Name),
        labels: (one.Labels ?? {}) as Record<string, string>,
        subnets: (one.IPAM?.Config ?? []).flatMap((c) => (c.Subnet ? [c.Subnet] : [])),
      }));
    },
    async bridgeGateway() {
      try {
        const info = (await client.getNetwork("bridge").inspect()) as {
          Driver?: string;
          IPAM?: { Config?: { Gateway?: string }[] | null };
        };
        if (info.Driver !== "bridge") return null;
        return (info.IPAM?.Config ?? []).map((c) => String(c.Gateway ?? "")).find(isBridgeAddress) ?? null;
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    async createNetwork(o) {
      const config =
        o.subnet === undefined
          ? []
          : [{ Subnet: o.subnet, Gateway: o.gateway, ...(o.ipRange ? { IPRange: o.ipRange } : {}) }];
      await client.createNetwork({
        Name: o.name,
        Driver: "bridge",
        Labels: o.labels,
        ...(o.bridge ? { Options: { "com.docker.network.bridge.name": o.bridge } } : {}),
        ...(config.length > 0 ? { IPAM: { Driver: "default", Config: config } } : {}),
      });
    },
    async removeNetwork(name) {
      try {
        await client.getNetwork(name).remove();
      } catch (err) {
        if (!notFound(err)) throw err;
      }
    },
    async connect(network, container, o) {
      await client.getNetwork(network).connect({
        Container: container,
        ...(o?.ip || o?.gwPriority !== undefined
          ? {
              EndpointConfig: {
                ...(o.ip ? { IPAMConfig: { IPv4Address: o.ip } } : {}),
                ...(o.gwPriority !== undefined ? { GwPriority: o.gwPriority } : {}),
              },
            }
          : {}),
      });
    },
    async disconnect(network, container) {
      try {
        await client.getNetwork(network).disconnect({ Container: container, Force: true });
      } catch (err) {
        if (!notFound(err)) throw err;
      }
    },
    async containersOn(network) {
      const all = await client.listContainers({ all: true, filters: { network: [network] } });
      return all.map((one: { Names?: string[] }) => String(one.Names?.[0] ?? "").replace(/^\//, "")).filter(Boolean);
    },
    async createContainer(name, body) {
      const made = await client.createContainer({ ...body, name });
      return String(made.id);
    },
    async start(ref) {
      await client.getContainer(ref).start();
    },
    async remove(ref) {
      try {
        await client.getContainer(ref).remove({ force: true });
      } catch (err) {
        if (!notFound(err)) throw err;
      }
    },
    async kill(ref, signal) {
      await client.getContainer(ref).kill({ signal });
    },
    async hasImage(image) {
      try {
        await client.getImage(image).inspect();
        return true;
      } catch (err) {
        if (notFound(err)) return false;
        throw err;
      }
    },
    async pull(image) {
      // The way every other image of the host is pulled (containers.pullImage): its errors name the image.
      await pullImage(client, image);
    },
    async version() {
      const v = await client.version();
      return String(v.Version ?? "");
    },
    async logs(name, tail) {
      const out = await client.getContainer(name).logs({ stdout: true, stderr: true, tail, follow: false });
      return logLines(Buffer.isBuffer(out) ? out : Buffer.from(out as unknown as string));
    },
    events(onEvent, onOpen) {
      let closed = false;
      let stream: NodeJS.ReadableStream | null = null;
      let pause: ReturnType<typeof setTimeout> | null = null;
      const destroy = (s: NodeJS.ReadableStream | null) => (s as unknown as { destroy?: () => void } | null)?.destroy?.();

      // The stream ends when Docker restarts: opened again after a pause, until stopped.
      const again = () => {
        if (closed || pause) return;
        stream = null;
        pause = setTimeout(() => {
          pause = null;
          open();
        }, EVENTS_AGAIN_MS);
        pause.unref?.();
      };

      const open = () => {
        void client
          .getEvents({ filters: { type: ["container"], event: ["create", "destroy"] } })
          .then((s: NodeJS.ReadableStream) => {
            if (closed) {
              destroy(s);
              return;
            }
            stream = s;
            let rest = "";
            let gone = false;
            const lost = () => {
              if (gone) return;
              gone = true;
              again();
            };
            s.on("data", (chunk: Buffer) => {
              rest += chunk.toString("utf-8");
              const lines = rest.split("\n");
              rest = lines.pop() ?? "";
              for (const line of lines) {
                try {
                  const e = JSON.parse(line) as { Action?: string; Actor?: { Attributes?: Record<string, string> } };
                  if (e.Action === "create" || e.Action === "destroy") {
                    onEvent({ action: e.Action, labels: e.Actor?.Attributes ?? {} });
                  }
                } catch {
                  // not an event
                }
              }
            });
            s.on("error", lost);
            s.on("end", lost);
            s.on("close", lost);
            try {
              onOpen?.();
            } catch (err) {
              // The follower's own failure: the stream stays open, and no second one is opened.
              console.error("[routing] Following Docker's events:", err);
            }
          })
          .catch(again);
      };

      open();
      return () => {
        closed = true;
        if (pause) clearTimeout(pause);
        pause = null;
        destroy(stream);
      };
    },
  };
}
