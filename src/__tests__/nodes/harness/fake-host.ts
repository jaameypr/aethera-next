import { CONTAINER_RUNNING_TEXT, HostError } from "@/host/errors";
import { FIREWALL_OFF } from "@/host/firewall/status";
import type {
  ContainerMetrics,
  FirewallState,
  Host,
  HostContainerEvent,
  LogLine,
  RoutingState,
  RoutingWish,
  ServerRef,
  StreamHandle,
} from "@/host/types";

/**
 * A host in memory, for the tests that run a runner in the test's process:
 * containers with labels, a log, a state, Docker's events. Not Docker: just
 * what the panel and the runner read of it.
 */

export interface FakeContainer {
  id: string;
  server: ServerRef;
  labels: Record<string, string>;
  running: boolean;
  exitCode: number;
  ports: number[];
  log: LogLine[];
  followers: Set<{ onLine(line: LogLine): void; onEnd(reason: string): void }>;
  spec: Record<string, unknown>;
}

export function fakeHost(name = "node") {
  const containers = new Map<string, FakeContainer>();
  const eventSinks = new Set<{ onEvent(event: HostContainerEvent): void }>();
  const listeners = new Set<number>();
  const metricsFollowers = new Set<{ onMetrics(m: ContainerMetrics): void; onEnd(): void }>();
  let counter = 0;
  const stopped: string[] = [];
  const started: string[] = [];
  let uptime = 3600;

  const newId = () => `${name.charCodeAt(0).toString(16)}${(++counter).toString(16)}`.padStart(64, "0");
  const now = () => Date.now();

  let lastTime = 0;
  function emit(action: string, c: FakeContainer, extra: Record<string, string> = {}) {
    // Each event a millisecond after the one before, as Docker's would be.
    lastTime = Math.max(lastTime + 1, now());
    const event: HostContainerEvent = {
      action,
      containerId: c.id,
      attributes: { ...c.labels, ...extra },
      time: lastTime,
      timeNano: lastTime * 1e6,
    };
    for (const sink of [...eventSinks]) sink.onEvent(event);
  }

  function get(id: string): FakeContainer {
    const c = containers.get(id);
    if (!c) throw new HostError("CONTAINER_NOT_FOUND", "There is no such container");
    return c;
  }

  function say(c: FakeContainer, message: string) {
    const line: LogLine = { stream: "stdout", message, timestamp: new Date().toISOString() };
    c.log.push(line);
    for (const f of [...c.followers]) f.onLine(line);
  }

  const applied: RoutingWish[] = [];
  const routing = {
    applied,
    apply: async (wish: RoutingWish): Promise<RoutingState> => {
      applied.push(wish);
      return {
        router: wish.domain ? "running" : "off",
        current: true,
        startedAt: 1,
        detail: null,
        routes: wish.routes.map((r) => ({ name: r.name, live: true })),
        networks: 0,
      };
    },
    status: async (): Promise<RoutingState> => ({
      router: "off",
      current: true,
      startedAt: null,
      detail: null,
      routes: [],
      networks: 0,
    }),
    restartRouter: async (): Promise<RoutingState> => routing.status(),
  };

  /** What the node's firewall sync applied last: a test sets `state`. */
  const firewall = {
    state: FIREWALL_OFF as FirewallState,
    status: async (): Promise<FirewallState> => firewall.state,
  };

  const host: Host = {
    id: "local",
    routing,
    firewall,
    containers: {
      async deploy(server, spec) {
        for (const [id, c] of containers) {
          if (c.server.projectKey === server.projectKey && c.server.identifier === server.identifier) {
            containers.delete(id);
            emit("destroy", c);
          }
        }
        const id = newId();
        const ports = (spec.ports ?? []).map((p) => p.host ?? p.container);
        const c: FakeContainer = {
          id,
          server,
          labels: {
            ...spec.labels,
            "aethera.type": "minecraft",
            "aethera.project": server.projectKey,
            "aethera.identifier": server.identifier,
          },
          running: true,
          exitCode: 0,
          ports,
          log: [],
          followers: new Set(),
          spec: spec as Record<string, unknown>,
        };
        containers.set(id, c);
        emit("start", c);
        say(c, "Starting stand-in server");
        return { containerId: id, status: "running" };
      },
      async inspect(id) {
        const c = containers.get(id);
        if (!c) return null;
        return {
          state: {
            running: c.running,
            exitCode: c.exitCode,
            oomKilled: false,
            status: c.running ? "running" : "exited",
            startedAt: new Date().toISOString(),
          },
          labels: c.labels,
        };
      },
      async givenEnv(id) {
        const c = containers.get(id);
        if (!c) return null;
        const env = (c.spec.env ?? {}) as Record<string, string>;
        return Object.entries(env).map(([name, value]) => `${name}=${value}`);
      },
      async start(id) {
        const c = get(id);
        if (c.running) throw Object.assign(new Error("already running"), { code: "CONTAINER_ALREADY_RUNNING" });
        c.running = true;
        started.push(id);
        emit("start", c);
      },
      async stop(id) {
        const c = get(id);
        if (!c.running) throw Object.assign(new Error("already stopped"), { code: "CONTAINER_ALREADY_STOPPED" });
        stopped.push(id);
        emit("kill", c, { signal: "15" });
        c.running = false;
        c.exitCode = 0;
        emit("die", c, { exitCode: "0" });
        emit("stop", c);
      },
      async remove(id, how) {
        const c = get(id);
        if (how.mode === "stopped" && c.running) throw new HostError("REFUSED", CONTAINER_RUNNING_TEXT);
        containers.delete(id);
        c.running = false;
        emit("destroy", c);
      },
      async list() {
        return [...containers.values()].map((c) => ({
          id: c.id,
          name: `aethera-mc-${c.server.projectKey}-${c.server.identifier}`,
          image: "nodes-test-mc:stable",
          state: c.running ? "running" : "exited",
          status: c.running ? "Up" : "Exited",
          ports: c.ports.map((p) => ({ privatePort: p, publicPort: p, type: "tcp" })),
          created: 1,
        }));
      },
      async listRunningServers() {
        return [...containers.values()]
          .filter((c) => c.running)
          .map((c) => ({ id: c.id, state: "running", labels: c.labels }));
      },
      async pullImage() {},
      async sendLine(id, line) {
        say(get(id), `> ${line}`);
      },
      async tailLogs(id, lines) {
        return get(id)
          .log.slice(-lines)
          .map((l) => ({ stream: l.stream, timestamp: l.timestamp, message: l.message }));
      },
      async followLogs(id, options, sink) {
        const c = get(id);
        for (const line of c.log.slice(-options.tail)) sink.onLine(line);
        c.followers.add(sink);
        return { stop: () => void c.followers.delete(sink) };
      },
      async metrics(id) {
        get(id);
        return { time: now(), cpu: { percent: 12.5, cores: 2 }, memory: { usedBytes: 1e9, limitBytes: 4e9, percent: 25 } };
      },
      async followMetrics(id, sink) {
        get(id);
        metricsFollowers.add(sink);
        const timer = setInterval(
          () => sink.onMetrics({ time: now(), cpu: { percent: 5, cores: 2 }, memory: { usedBytes: 1, limitBytes: 2, percent: 50 } }),
          50,
        );
        return {
          stop: () => {
            clearInterval(timer);
            metricsFollowers.delete(sink);
          },
        } satisfies StreamHandle;
      },
      async watchEvents(sink) {
        eventSinks.add(sink);
        return { stop: () => void eventSinks.delete(sink) };
      },
    },
    ports: {
      async check(port, options) {
        for (const c of containers.values()) {
          if (c.id === options?.ignoreContainerId) continue;
          if (c.running && c.ports.includes(port)) return { status: "taken", by: "container", container: c.id.slice(0, 12) };
        }
        return listeners.has(port) ? { status: "taken", by: "listener" } : { status: "free" };
      },
    },
    serverDir: {
      ensure: async () => ({ movedAside: null }),
      size: async () => 4096,
      remove: async () => {},
      locate: async (s) => ({ path: `/srv/${s.projectKey}-${s.identifier}`, folder: `${s.projectKey}-${s.identifier}`, exists: true }),
    },
    files: {} as Host["files"],
    textFiles: {
      read: async () => ({ status: "missing" }),
      write: async () => ({ status: "missing" }),
      create: async () => {},
      find: async () => ({ files: [], counted: 0 }),
    },
    addons: {} as Host["addons"],
    backups: {} as Host["backups"],
    transfer: {} as Host["transfer"],
    system: {
      ping: async () => {},
      uptimeSeconds: async () => uptime,
      health: async () => ({ daemon: "connected", circuit: "closed", activeStreams: 0, pendingOperations: 0 }),
      memory: async () => ({ total: 8e9, free: 4e9 }),
      diskUsage: async () => ({ dataDir: { path: "/d", size: 0 }, backupDir: { path: "/b", size: 0 } }),
      capacity: async () => ({
        memory: { total: 8e9, free: 4e9 },
        cores: 4,
        disk: { data: { total: 1e11, free: 5e10 }, backup: null },
      }),
    },
  };

  return {
    host,
    routing,
    firewall,
    containers,
    stopped,
    started,
    /** Something outside the panel listens on a port. */
    listen: (port: number) => listeners.add(port),
    say: (id: string, message: string) => say(get(id), message),
    /** The server's process exits with this code; Docker starts it again (restart policy). */
    crash(id: string, exitCode = 1) {
      const c = get(id);
      emit("die", c, { exitCode: String(exitCode) });
      emit("start", c);
    },
    /** The container exits and stays down (a boot left it so). */
    exit(id: string) {
      const c = get(id);
      c.running = false;
    },
    setUptime: (seconds: number) => {
      uptime = seconds;
    },
    followers: (id: string) => get(id).followers.size,
    metricsFollowers: () => metricsFollowers.size,
  };
}
