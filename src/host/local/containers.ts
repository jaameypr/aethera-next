import {
  ContainerAlreadyStoppedError,
  ContainerNotFoundError,
  getMetrics,
  listContainers,
  pullImage,
  startContainer,
  streamMetrics,
  subscribeEvents,
  tailLogs,
  type ContainerConfig,
  type ContainerMetrics as LibraryMetrics,
} from "@pruefertit/docker-orchestrator";
import { CONTAINER_PREFIX_MC } from "../container-spec";
import { followContainerLog } from "./log-follow";
import { olderFolderCheck, type LocalHostDeps } from "./deps";
import type { DockerClient } from "./docker-client";
import { hardenedPids, hardenedSecurity, serverHardening, showsHardening } from "./hardening";
import { refuseNewServerFolder } from "./new-folder-guard";
import { toContainerSpec } from "../container-spec";
import { logTailLines } from "../limits";
import { CONTAINER_RUNNING_TEXT, HostError, isContainerNotFound, nothingToStop } from "../errors";
import { ROUTE_PROXY_LABEL } from "../rules/routing";
import { AUTOPAUSE_HARDENED_TEXT, AUTOPAUSE_KEY, enablesAutopause, HARDENED_LABEL, PIDS_LIMIT_ENV } from "../rules/hardening";
import { ROUTING_OFF_TEXT, type LocalRouting } from "../routing";
import { turnProxyOff } from "../routing/proxy-setup";
import { assertServerRef } from "../paths";
import type {
  ContainerMetrics,
  ContainerSpec,
  HostContainerEvent,
  HostContainers,
  ServerRef,
} from "../types";

/** Where the game keeps its files inside the container. */
const DATA_MOUNT = "/data";

/*
 * A stop that reaches the server once it can take it (stopGently), for a
 * stop and for the stop before a removal alike.
 *
 * Docker drops the stop signal for a container it is about to restart (its
 * process has just ended and the restart policy brings it back): the restart
 * still happens, and nobody tells the new process to stop. So the stop first
 * waits until Docker has the process running again, for at most
 * RESTART_WAIT_MS, and gives a process that has just started a moment
 * (RESTARTED_GRACE_MS, counted from State.StartedAt, never longer whatever
 * Docker's clock says) to set up its handling of the stop signal.
 *
 * A moment is not always enough. As the container's first process, a
 * process without a handler for the signal drops it, and the real image
 * starts as a chain of shell scripts, for seconds, before its server runner
 * takes over (#121). One `docker stop` then ends only with its kill at the
 * timeout, while the server loads. So the container's stop signal (SIGTERM
 * unless its image says otherwise) is sent again while the container runs,
 * less often each time (RESEND_MS, doubled up to RESEND_MAX_MS: an image that
 * takes a second signal as "quit now" gets few), and the kill comes once the
 * timeout has passed since the first, never later. Docker takes a kill with
 * the container's stop signal as a stop that was asked for: unless-stopped
 * leaves the container down.
 *
 * Docker failing a look or a signal once (a 500 while containerd is busy, a
 * connection that breaks) is ridden out: the stop goes on to its timeout.
 * Only "gone", "not running" and a refusal of the signal while it runs (a
 * paused container) end it early. A stop that ran to its end,
 * the kill included, says so (StopGaveUp): a removal after it does not wait
 * again. One that failed before then leaves the removal the time left.
 *
 * At most RESTART_WAIT_MS + RESTARTED_GRACE_MS + the timeout + Docker's own
 * wait inside the kill (up to 12 s) + KILLED_WAIT_MS, within the timeout +
 * 60 s a node's order allows.
 */
const RESTART_WAIT_MS = 15_000;
const RESTART_POLL_MS = 100;
const RESTARTED_GRACE_MS = 1_000;
const RESEND_MS = 2_000;
const RESEND_MAX_MS = 8_000;
/** How often the stop looks whether the container still runs. */
const STOP_POLL_MS = 250;
/** After the kill: how long Docker may take to say that the container ended. */
const KILLED_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What a stop reads of a container. */
interface StopView {
  State?: { Restarting?: boolean; Running?: boolean; StartedAt?: string };
  Config?: { StopSignal?: string };
}

async function look(client: DockerClient, containerId: string): Promise<StopView | null> {
  try {
    return ((await client.getContainer(containerId).inspect()) as StopView | undefined) ?? null;
  } catch {
    // The stop asks again, and says what is wrong.
    return null;
  }
}

/** The container once Docker has it running again (see above); null when it could not be looked at. */
async function untilRestarted(client: DockerClient, containerId: string): Promise<StopView | null> {
  const end = Date.now() + RESTART_WAIT_MS;
  let seen = await look(client, containerId);
  let waited = false;
  while (seen?.State?.Restarting === true) {
    waited = true;
    if (Date.now() >= end) return seen;
    await sleep(RESTART_POLL_MS);
    seen = await look(client, containerId);
  }
  if (waited) {
    await sleep(RESTARTED_GRACE_MS);
    return seen;
  }
  if (!seen?.State?.Running) return seen;
  const started = Date.parse(seen.State.StartedAt ?? "");
  if (!Number.isFinite(started)) return seen;
  const left = Math.min(RESTARTED_GRACE_MS, started + RESTARTED_GRACE_MS - Date.now());
  if (left > 0) await sleep(left);
  return seen;
}

/**
 * Whether the container still runs. One that is gone does not; one Docker
 * could not look at is taken to run (the stop goes on to its timeout).
 */
async function stillRuns(client: DockerClient, containerId: string): Promise<boolean> {
  try {
    const seen = (await client.getContainer(containerId).inspect()) as StopView | undefined;
    return seen?.State?.Running === true;
  } catch (err) {
    return !isContainerNotFound(err);
  }
}

/**
 * Sends the container `signal`: false when it does not run (any more) to
 * take it. A signal Docker failed to send for another reason counts as sent:
 * the next one goes out as planned.
 */
async function send(client: DockerClient, containerId: string, signal: string): Promise<boolean> {
  try {
    await client.getContainer(containerId).kill({ signal });
    return true;
  } catch (err) {
    const status = (err as { statusCode?: number } | null)?.statusCode;
    if (status === 404) return false;
    // "Not running", or a refusal for another reason (a paused container):
    // only the first ends the stop.
    if (status === 409) {
      if (!(await stillRuns(client, containerId))) return false;
      throw err;
    }
    return true;
  }
}

/** A stop that ran to its end, its kill included, and the container still runs. */
class StopGaveUp extends Error {
  constructor(containerId: string) {
    super(`The container ${containerId} did not stop, not even when killed`);
    this.name = "StopGaveUp";
  }
}

/** A stop's deadline (its first signal + the timeout), once it has one. */
interface StopRun {
  deadline: number | null;
}

/** The seconds a stop that failed early leaves for the removal's own stop. */
function timeLeft(run: StopRun, timeoutSeconds: number): number {
  if (run.deadline === null) return timeoutSeconds;
  return Math.max(0, Math.ceil((run.deadline - Date.now()) / 1000));
}

/**
 * Stops a container (see above). Says, as Docker's own stop did, that it is
 * gone (ContainerNotFoundError) or not running (ContainerAlreadyStoppedError).
 */
async function stopGently(
  client: DockerClient,
  containerId: string,
  timeoutSeconds: number,
  run: StopRun = { deadline: null },
): Promise<void> {
  let seen = await untilRestarted(client, containerId);
  if (!seen) {
    try {
      seen = ((await client.getContainer(containerId).inspect()) as StopView | undefined) ?? {};
    } catch (err) {
      if (isContainerNotFound(err)) throw new ContainerNotFoundError(containerId, err instanceof Error ? err : undefined);
      throw err;
    }
  }
  if (!seen.State?.Running) throw new ContainerAlreadyStoppedError(containerId);

  const signal = seen.Config?.StopSignal || "SIGTERM";
  const deadline = Date.now() + Math.max(0, timeoutSeconds) * 1000;
  run.deadline = deadline;
  let gap = RESEND_MS;
  for (;;) {
    if (!(await send(client, containerId, signal))) return;
    // Never past the deadline, however far apart the signals have grown.
    const next = Math.min(Date.now() + gap, deadline);
    gap = Math.min(gap * 2, RESEND_MAX_MS);
    for (;;) {
      if (!(await stillRuns(client, containerId))) return;
      const left = next - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(STOP_POLL_MS, left));
    }
    if (Date.now() >= deadline) break;
  }

  if (!(await send(client, containerId, "SIGKILL"))) return;
  const end = Date.now() + KILLED_WAIT_MS;
  while (await stillRuns(client, containerId)) {
    if (Date.now() >= end) throw new StopGaveUp(containerId);
    await sleep(STOP_POLL_MS);
  }
}

/** The name of a server's container. */
export function serverContainerName(server: ServerRef): string {
  return `${CONTAINER_PREFIX_MC}${server.projectKey}-${server.identifier}`;
}

/**
 * The configuration a server's container is created from: what the panel
 * asked for, under the server's name, with the server's own folder as its
 * only mount and the labels that say whose container it is. A spec cannot
 * ask for another mount, for privileges or for the host's network: those
 * fields are not taken over. Hardened (AETHERA_SERVER_HARDENING, see
 * hardening.ts), the host also drops capabilities and new privileges, and
 * labels the container so (HARDENED_LABEL, which no spec can set).
 */
export function containerConfig(
  server: ServerRef,
  spec: ContainerSpec,
  serverDir: string,
  options: { hardened?: boolean; network?: string } = {},
): ContainerConfig {
  const config: Record<string, unknown> = { ...toContainerSpec(spec) };
  // Never the orchestrator's: the host acts on both itself.
  delete config.routing;
  delete config.proxyOff;
  // The host's own labels: a caller cannot ask for a route, nor say the container is hardened.
  const labels = Object.fromEntries(
    Object.entries(spec.labels ?? {}).filter(([key]) => !key.startsWith("aethera.route.") && key !== HARDENED_LABEL),
  );

  config.name = serverContainerName(server);
  config.mounts = [{ type: "bind", source: serverDir, target: DATA_MOUNT, readOnly: false }];
  config.labels = {
    ...labels,
    "aethera.type": "minecraft",
    "aethera.identifier": server.identifier,
    "aethera.project": server.projectKey,
    ...(options.network && spec.routing ? { [ROUTE_PROXY_LABEL]: spec.routing.proxy } : {}),
    // How the panel tells a container made hardened from one made before (kept-container).
    ...(options.hardened ? { [HARDENED_LABEL]: "true" } : {}),
  };
  if (options.network) {
    // The project's network only. The ports stay as given (RCON, UDP add-ons).
    config.networks = { [options.network]: {} };
  }
  if (options.hardened) config.security = hardenedSecurity();
  // The pids limit is the host's own, as the hardened label is: set while it
  // hardens, never taken from a spec (a node's guard refuses one).
  const resources: Record<string, unknown> = { ...((config.resources ?? {}) as Record<string, unknown>) };
  delete resources.pids;
  if (options.hardened) resources.pids = hardenedPids();
  if (config.resources !== undefined || options.hardened) config.resources = resources;
  return config as unknown as ContainerConfig;
}

/**
 * A container's labels, the hardened label only where its host settings show
 * the hardening (showsHardening): Docker merges an image's labels into its
 * container's, so an image could otherwise pass one made without hardening as
 * hardened, and the panel would keep it as it is. Whoever reads the label
 * (a kept container, the server page's notice) reads what the container is.
 * `dockerLimitsPids` is asked only for a container that carries the label.
 */
async function labelsAsMade(
  labels: Record<string, string> | undefined,
  hostConfig: unknown,
  dockerLimitsPids: () => Promise<boolean>,
): Promise<Record<string, string>> {
  const seen = { ...(labels ?? {}) };
  if (HARDENED_LABEL in seen && !showsHardening(hostConfig as Record<string, unknown> | undefined, await dockerLimitsPids())) {
    delete seen[HARDENED_LABEL];
  }
  return seen;
}

/**
 * The image a container of `spec` is made from, as the orchestrator names it
 * (its buildContainerConfig, with the minecraft preset's image and tag where
 * the spec has none): the one it pulls when it is not there.
 */
function imageRefOf(spec: ContainerSpec): string {
  const image = spec.image || process.env.AETHERA_MINECRAFT_IMAGE || "itzg/minecraft-server";
  const base = image.includes(":") ? image.split(":")[0] : image;
  return `${base}:${spec.tag || "stable"}`;
}

/**
 * A hardened host makes no container that turns the image's autopause on
 * (ENABLE_AUTOPAUSE): its knockd cannot start without new privileges, and the
 * server would never pause. A server's own env is no way out of hardening, so
 * the container is refused, not made without it. The key may come from the
 * server's env or from the image's own (one a node allows besides itzg's); the
 * server's own value wins, as it does in the container. An image that is not
 * there yet is pulled first, as the deploy would.
 */
async function refuseAutopause(client: DockerClient, spec: ContainerSpec): Promise<void> {
  const env = spec.env ?? {};
  if (enablesAutopause(env)) throw new HostError("REFUSED", AUTOPAUSE_HARDENED_TEXT);
  if (Object.hasOwn(env, AUTOPAUSE_KEY)) return;
  const ref = imageRefOf(spec);
  const imageEnv = async () => ((await client.getImage(ref).inspect())?.Config?.Env ?? []) as string[];
  let own: string[];
  try {
    own = await imageEnv();
  } catch (err) {
    if ((err as { statusCode?: number })?.statusCode !== 404) throw err;
    await pullImage(client, ref);
    own = await imageEnv();
  }
  if (enablesAutopause(own)) throw new HostError("REFUSED", AUTOPAUSE_HARDENED_TEXT);
}

function toMetrics(metrics: LibraryMetrics): ContainerMetrics {
  return {
    time: metrics.timestamp instanceof Date ? metrics.timestamp.getTime() : Date.now(),
    cpu: { percent: metrics.cpu.percent, cores: metrics.cpu.cores },
    memory: {
      usedBytes: metrics.memory.usedBytes,
      limitBytes: metrics.memory.limitBytes,
      percent: metrics.memory.percent,
    },
  };
}

function isoOrNull(time: unknown): string | null {
  if (!(time instanceof Date) || Number.isNaN(time.getTime())) return null;
  return time.toISOString();
}

/** Port 25565 on the host belongs to the router while the host routes by hostname. */
function publishesRouterPort(spec: ContainerSpec): boolean {
  return (spec.ports ?? []).some((port) => port.host === 25565 && (port.protocol ?? "tcp") === "tcp");
}

/** The port the game listens on in its container: SERVER_PORT, or 25565 when it is absent or no port. */
function gamePortOf(spec: ContainerSpec): number {
  const text = spec.env?.SERVER_PORT ?? "";
  const port = /^[0-9]{1,5}$/.test(text) ? Number(text) : 0;
  return port >= 1 && port <= 65535 ? port : 25565;
}

/**
 * A routed server's game port published on TCP, whatever the host port: a
 * way in past the router, where anyone could send a PROXY header that a
 * Paper server trusts. RCON and UDP add-ons stay.
 */
function publishedGamePort(spec: ContainerSpec): number | null {
  const game = gamePortOf(spec);
  const published = (spec.ports ?? []).some((port) => port.container === game && (port.protocol ?? "tcp") === "tcp");
  return published ? game : null;
}

export function createLocalContainers(deps: LocalHostDeps, routing?: LocalRouting): HostContainers {
  const docker = () => deps.docker.getDockerClient();
  const orchestrator = () => deps.docker.getOrchestrator();

  // Whether this host's Docker can limit a container's processes (its info's
  // PidsLimit). One without the pids controller (an old kernel, some LXC
  // guests, rootless Docker on cgroup v1) drops a hardened container's limit
  // when it makes it. Asked once; an ask that fails is asked again next time
  // and counts as able meanwhile, the stricter reading (showsHardening).
  let limitsPids: Promise<boolean> | null = null;
  function dockerLimitsPids(): Promise<boolean> {
    limitsPids ??= (async () => {
      const info = (await (await docker()).info()) as { PidsLimit?: unknown } | null;
      return info?.PidsLimit !== false;
    })().catch(() => {
      limitsPids = null;
      return true;
    });
    return limitsPids;
  }

  /**
   * Docker warns "PIDs limit discarded" when it makes a container on such a
   * host, but its client drops a create's warnings: said here instead, for
   * each hardened container made there.
   */
  async function sayPidsDiscarded(server: { projectKey: string; identifier: string }): Promise<void> {
    if (await dockerLimitsPids()) return;
    console.warn(
      `[aethera] Docker on this host cannot limit a container's processes (no pids controller): it discarded the limit ` +
        `(${PIDS_LIMIT_ENV}) of the hardened container of server ${server.projectKey}/${server.identifier} ("PIDs limit discarded").`,
    );
  }

  /** The routes follow the containers; the action itself has succeeded, so a failure here is logged. */
  async function refreshRoutes(): Promise<void> {
    if (!routing) return;
    try {
      if (await routing.domain()) await routing.refresh();
    } catch (err) {
      console.error("[routing] refreshing the routes failed:", err);
    }
  }

  async function deployConfig(config: ContainerConfig) {
    const orch = await orchestrator();
    const deployed = (result: { containerId: string; status: string }) => ({
      containerId: result.containerId,
      status: result.status,
    });
    try {
      return deployed(await orch.deploy(config));
    } catch (deployErr: unknown) {
      const e = deployErr as { cause?: { json?: { message?: string } }; message?: string };
      const msg = e?.cause?.json?.message ?? e?.message ?? "";
      if (!msg.includes("is already in use")) throw deployErr;

      // A container with this server's name was left behind. Replace it.
      console.log(`[server] Removing stale container ${config.name} and retrying deploy`);
      const client = await docker();
      try {
        await client.getContainer(config.name!).remove({ force: true });
      } catch {
        // container might already be gone
      }
      return deployed(await orch.deploy(config));
    }
  }

  return {
    async deploy(server, spec) {
      assertServerRef(server);
      // The host's own refusals, before anything is made.
      if (spec.routing) {
        if (!routing || !(await routing.domain())) throw new HostError("REFUSED", ROUTING_OFF_TEXT);
      }
      if (routing && publishesRouterPort(spec) && (await routing.domain())) {
        throw new HostError("REFUSED", "Port 25565 is the router's on this host");
      }
      const game = spec.routing ? publishedGamePort(spec) : null;
      if (game !== null) {
        throw new HostError("REFUSED", `A routed server does not publish its game port (${game}/tcp): players reach it through the router`);
      }
      // Read once: the container is made as the check found it.
      const hardened = serverHardening();
      if (hardened) await refuseAutopause(await docker(), spec);
      // Before anything makes the server's folder.
      await refuseNewServerFolder(deps, server);

      const serverDir = deps.storage.getServerDataPath(server.projectKey, server.identifier);
      await deps.storage.ensureServerDir(
        server.projectKey,
        server.identifier,
        olderFolderCheck(deps, server),
      );

      if (spec.routing && routing) {
        const result = await routing.deployRouted(
          server,
          { proxy: spec.routing.proxy, proxyOff: spec.proxyOff },
          (network) =>
            deployConfig(containerConfig(server, spec, serverDir, { hardened, network })),
        );
        if (hardened) await sayPidsDiscarded(server);
        await refreshRoutes();
        return result;
      }

      if (spec.proxyOff) await turnProxyOff(serverDir, spec.proxyOff);
      const result = await deployConfig(containerConfig(server, spec, serverDir, { hardened }));
      if (hardened) await sayPidsDiscarded(server);
      await refreshRoutes();
      return result;
    },

    async inspect(containerId) {
      const client = await docker();
      let data;
      try {
        data = await client.getContainer(containerId).inspect();
      } catch (err) {
        if (isContainerNotFound(err)) return null;
        throw err;
      }

      const state = data.State;
      return {
        state: state
          ? {
              running: !!state.Running,
              exitCode: state.ExitCode ?? 0,
              oomKilled: !!state.OOMKilled,
              status: state.Status ?? (state.Running ? "running" : "exited"),
              startedAt: state.StartedAt,
            }
          : null,
        labels: await labelsAsMade(data.Config?.Labels, data.HostConfig, dockerLimitsPids),
      };
    },

    async givenEnv(containerId) {
      const client = await docker();
      let data;
      try {
        data = await client.getContainer(containerId).inspect();
      } catch (err) {
        if (isContainerNotFound(err)) return null;
        throw err;
      }
      const env: string[] = data.Config?.Env ?? [];
      if (env.length === 0) return [];
      // What the image sets is the image's (its PATH, its UID): the
      // container's own is the rest. The image a container was made from is
      // there as long as the container is.
      const image = await client.getImage(data.Image).inspect();
      const own = new Set<string>(image.Config?.Env ?? []);
      return env.filter((entry) => !own.has(entry));
    },

    async start(containerId) {
      const client = await docker();
      if (routing && (await routing.domain())) {
        // A routed server's PROXY file is written again before it starts. A
        // host that does not route starts as before, without this look.
        let labels: Record<string, string> = {};
        try {
          labels = (await client.getContainer(containerId).inspect())?.Config?.Labels ?? {};
        } catch {
          // The start itself says what is wrong.
        }
        await routing.beforeStart(labels);
      }
      await startContainer(client, containerId);
      await refreshRoutes();
    },

    async stop(containerId, timeoutSeconds) {
      await stopGently(await docker(), containerId, timeoutSeconds);
    },

    async remove(containerId, how) {
      if (how.mode === "graceful") {
        // The server saves first: the stop reaches it (or it has stopped
        // already, or is gone, which the removal then says). A stop that ran
        // to its end, its kill included, had its time: the removal's own stop
        // only kills. One that failed before then leaves it the time left.
        const run: StopRun = { deadline: null };
        let timeout = how.stopTimeoutSeconds;
        try {
          await stopGently(await docker(), containerId, how.stopTimeoutSeconds, run);
        } catch (err) {
          if (err instanceof StopGaveUp) timeout = 0;
          else if (!nothingToStop(err)) {
            timeout = timeLeft(run, how.stopTimeoutSeconds);
            console.warn(`[containers] The stop before removing ${containerId} failed; Docker's own stop goes on:`, err);
          }
        }
        const orch = await orchestrator();
        await orch.destroy(containerId, { timeout });
        await refreshRoutes();
        return;
      }
      if (how.mode === "force") {
        const orch = await orchestrator();
        await orch.destroy(containerId, { force: true, removeVolumes: false });
        await refreshRoutes();
        return;
      }

      if (how.mode === "stopped") {
        // Docker refuses to remove a running container without force: that
        // refusal is the check, made where the removal is, so a start between
        // a look and this call is not taken down. Docker refuses for other
        // reasons too, in words that change: the container's state says which
        // it was (one that is gone by then is said to be gone).
        const container = (await docker()).getContainer(containerId);
        try {
          await container.remove({ force: false });
        } catch (err) {
          if ((err as { statusCode?: number } | null)?.statusCode !== 409) throw err;
          const { State } = (await container.inspect()) as {
            State?: { Running?: boolean; Restarting?: boolean; Paused?: boolean };
          };
          if (State?.Running || State?.Restarting || State?.Paused) {
            throw new HostError("REFUSED", CONTAINER_RUNNING_TEXT);
          }
          throw err;
        }
        await refreshRoutes();
        return;
      }

      const client = await docker();
      // Normally already stopped; if not, the stop reaches the server, which
      // saves first. One that failed early: Docker's own stop for the time
      // left, before the removal kills.
      const run: StopRun = { deadline: null };
      try {
        await stopGently(client, containerId, how.stopTimeoutSeconds, run);
      } catch (err) {
        if (!(err instanceof StopGaveUp) && !nothingToStop(err)) {
          console.warn(`[containers] The stop before replacing ${containerId} failed; Docker's own stop goes on:`, err);
          await client
            .getContainer(containerId)
            .stop({ t: timeLeft(run, how.stopTimeoutSeconds) })
            .catch(() => {});
        }
      }
      await client.getContainer(containerId).remove({ force: true });
      await refreshRoutes();
    },

    async list(options) {
      const containers = await listContainers(await docker(), options?.all ?? true);
      return containers.map((c) => ({
        id: c.id,
        name: c.name,
        image: c.image,
        state: c.state,
        status: c.status,
        ports: (c.ports ?? []).map((p) => ({
          privatePort: p.privatePort,
          ...(p.publicPort !== undefined ? { publicPort: p.publicPort } : {}),
          type: p.type,
        })),
        created: c.created,
      }));
    },

    async listRunningServers() {
      const client = await docker();
      const containers: { Id: string; State: string; Labels?: Record<string, string> }[] =
        await client.listContainers({
          filters: JSON.stringify({
            label: ["aethera.identifier"],
            status: ["running"],
          }),
        });
      return containers.map((c) => ({ id: c.Id, state: c.State, labels: { ...(c.Labels ?? {}) } }));
    },

    async pullImage(image) {
      await pullImage(await docker(), image);
    },

    async sendLine(containerId, line) {
      const orch = await orchestrator();
      await orch.attach.send(containerId, line);
    },

    async tailLogs(containerId, lines) {
      const entries = await tailLogs(await docker(), containerId, logTailLines(lines));
      return entries.map((entry) => ({
        stream: entry.stream,
        timestamp: isoOrNull(entry.timestamp),
        message: entry.message,
      }));
    },

    async followLogs(containerId, options, sink) {
      return followContainerLog(await docker(), containerId, options, sink);
    },

    async metrics(containerId) {
      return toMetrics(await getMetrics(await docker(), containerId));
    },

    async followMetrics(containerId, sink) {
      const stream = await streamMetrics(await docker(), containerId);
      stream.on("data", (metrics) => sink.onMetrics(toMetrics(metrics)));
      stream.on("error", (err) => sink.onError(err));
      stream.on("end", () => sink.onEnd());
      return { stop: () => stream.stop() };
    },

    async watchEvents(sink) {
      // One subscription: it reconnects by itself when the stream drops.
      const subscription = await subscribeEvents(await docker(), { type: "container" });
      subscription.on("event", (event) => {
        const timeNano = (event.raw as { timeNano?: number } | undefined)?.timeNano;
        const plain: HostContainerEvent = {
          action: event.action,
          containerId: event.actor.id,
          attributes: event.actor.attributes,
          time: event.timestamp instanceof Date ? event.timestamp.getTime() : Date.now(),
          ...(timeNano !== undefined ? { timeNano } : {}),
        };
        sink.onEvent(plain);
      });
      subscription.on("error", (err: unknown) => sink.onError(err));
      return { stop: () => subscription.unsubscribe() };
    },
  };
}
