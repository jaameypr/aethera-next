import type { DockerClient } from "../local/docker-client";
import type { FirewallContainer } from "./ports";

/** What a container did, as the firewall's list follows it: came or went, started or stopped. */
export type FirewallEventAction = "create" | "destroy" | "start" | "die";

/** The Docker events the list follows. A start or a stop changes which ports run, which the sync opens over IPv6. */
const FOLLOWED: FirewallEventAction[] = ["create", "destroy", "start", "die"];

/** The pause before Docker's event stream is opened again after it ended or could not be opened. */
const EVENTS_AGAIN_MS = 5_000;

/** The only Docker surface of src/host/firewall/*. */
export interface FirewallDocker {
  /** Each container with an `aethera.type` label, running or not, as its configuration publishes its ports. */
  listAethera(): Promise<FirewallContainer[]>;
  /**
   * Follows the containers' create, destroy, start and die events until the
   * returned function is called. onReopen, each time the stream is open
   * again after it ended or could not be opened: what happened meanwhile
   * came as no event.
   */
  events(onEvent: (e: { action: FirewallEventAction; labels: Record<string, string> }) => void, onReopen?: () => void): () => void;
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

/**
 * Whether Docker holds the container's ports now: running, or paused. Not
 * "restarting", which Docker counts as Running while it waits to start the
 * container again, its ports given up.
 */
function runsNow(state: { Status?: unknown } | null | undefined): boolean {
  return state?.Status === "running" || state?.Status === "paused";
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
          running: runsNow(info.State as { Status?: unknown } | undefined),
        });
      }
      return found;
    },

    events(onEvent, onReopen) {
      let closed = false;
      /** Whether the stream ended, or could not be opened, since the last open. */
      let missed = false;
      let stream: NodeJS.ReadableStream | null = null;
      let pause: ReturnType<typeof setTimeout> | null = null;
      const destroy = (s: NodeJS.ReadableStream | null) => (s as unknown as { destroy?: () => void } | null)?.destroy?.();

      // The stream ends when Docker restarts: opened again after a pause, until stopped.
      const again = () => {
        if (closed || pause) return;
        missed = true;
        stream = null;
        pause = setTimeout(() => {
          pause = null;
          open();
        }, EVENTS_AGAIN_MS);
        pause.unref?.();
      };

      const open = () => {
        void client
          .getEvents({ filters: { type: ["container"], event: FOLLOWED } })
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
                  const action = FOLLOWED.find((one) => one === e.Action);
                  if (action) onEvent({ action, labels: e.Actor?.Attributes ?? {} });
                } catch {
                  // not an event
                }
              }
            });
            s.on("error", lost);
            s.on("end", lost);
            s.on("close", lost);
            if (missed) {
              missed = false;
              onReopen?.();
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
