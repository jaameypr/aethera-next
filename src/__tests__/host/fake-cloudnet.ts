import { HostError } from "@/host/errors";
import { relayCallProblem, type RestAnswer, type RestCall } from "@/host/protocol/cloudnet";
import { CONTROL_PAIRS } from "@/host/cloudnet/backups/control";
import type { Following } from "@/host/cloudnet/live-log";

/**
 * CloudNet's REST API as far as the runner's backups ask it, as 4.0.0-RC17
 * with module-rest 0.5.1 answered on a real node: stopped is PREPARED, a
 * service with autoDeleteOnStop is gone (404), a command is taken whether
 * or not anything runs it, and a game mode that keeps services running has a
 * stopped one back at once, unless it is in maintenance.
 */
export interface FakeService {
  task: string;
  nr: number;
  uniqueId: string;
  environment: string;
  static: boolean;
  autoDelete: boolean;
  node: string;
  running: boolean;
  /** Does nothing when told to stop on its console. */
  deaf: boolean;
  connectedAt: number;
  /** How many more looks find its process after it was stopped. */
  lingers: number;
  saving: boolean;
  log: string[];
  /** Does not say that it saved. */
  mute: boolean;
}

export class FakeCloudnet {
  services = new Map<string, FakeService>();
  tasks = new Map<string, { maintenance: boolean; minServiceCount: number }>();
  /** Each change of a game mode's maintenance. */
  switched: string[] = [];
  calls: string[] = [];
  commands: string[] = [];
  /** Nobody answers. */
  down = false;
  /** How often somebody starts a service again by hand right after a stop. */
  rival = 0;
  /** No WebSocket with a service's lines. */
  noLive = false;
  /** A start is answered as taken, and nothing starts. */
  refuseStart = false;
  /** CloudNet's own name of the node: another one once it joined a cluster that has this one. */
  node = "Node-1";
  /** Makes no service from a configuration. */
  refuseConfiguration = false;
  /** What a service was made from over REST, as it was sent. */
  posted: unknown[] = [];
  /** A plugin that switches a game mode's maintenance back on at once. */
  stuckMaintenance = false;
  onCommand: (command: string) => void | Promise<void> = () => {};
  private ids = 0;

  add(name: string, more: Partial<FakeService> = {}): FakeService {
    const [task, nr] = name.split("-");
    this.ids++;
    const service: FakeService = {
      task,
      nr: Number(nr),
      uniqueId: `id-${this.ids}`,
      environment: "MINECRAFT_SERVER",
      static: true,
      autoDelete: false,
      node: "Node-1",
      running: true,
      deaf: false,
      connectedAt: 1000 * this.ids,
      lingers: 0,
      saving: true,
      log: ['[12:00:00 INFO]: Done (3.2s)! For help, type "help"'],
      mute: false,
      ...more,
    };
    this.services.set(name, service);
    if (!this.tasks.has(task)) this.tasks.set(task, { maintenance: false, minServiceCount: 0 });
    return service;
  }

  /** A line of the server's, for whoever follows them. */
  say(name: string, line: string): void {
    this.services.get(name)?.log.push(line);
    for (const [of, onLine] of this.followers) if (of === name) onLine(line);
  }

  private readonly followers = new Set<[string, (line: string) => void]>();

  follow = async (path: string, onLine: (line: string) => void): Promise<Following | null> => {
    if (this.down || this.noLive) return null;
    const one: [string, (line: string) => void] = [path.split("/")[4], onLine];
    this.followers.add(one);
    let ended = false;
    return {
      get ended() {
        return ended;
      },
      close: () => {
        ended = true;
        this.followers.delete(one);
      },
    };
  };

  get following(): number {
    return this.followers.size;
  }

  stop(name: string): void {
    const s = this.services.get(name)!;
    s.running = false;
    if (s.autoDelete) this.services.delete(name);
    const task = this.tasks.get(s.task)!;
    if (this.rival > 0) {
      this.rival--;
      this.start(s);
    } else if (task.minServiceCount > 0 && !task.maintenance) {
      if (s.autoDelete) this.services.set(name, s);
      this.start(s);
    }
  }

  start(s: FakeService): void {
    if (s.running) return;
    s.running = true;
    s.saving = true;
    s.connectedAt++;
  }

  /** Processes in the service's folder now. */
  processes(name: string): number {
    const s = this.services.get(name);
    if (!s) return 0;
    if (!s.running && s.lingers > 0) {
      s.lingers--;
      return 1;
    }
    return s.running ? 1 : 0;
  }

  /** A service's configuration as CloudNet gives it, the fields included that may hold a secret. */
  configuration(s: FakeService) {
    return this.body(s).configuration;
  }

  private body(s: FakeService) {
    return {
      lifeCycle: s.running ? "RUNNING" : "PREPARED",
      connectedTime: s.running ? s.connectedAt : -1,
      configuration: {
        staticService: s.static,
        autoDeleteOnStop: s.autoDelete,
        environmentVariables: { DB_PASSWORD: "hunter2" },
        includes: [{ url: "https://user:hunter2@example.org/a.jar", destination: "a.jar" }],
        deployments: [],
        // What it says of a service without any, and takes from nobody (asCloudnetTakesIt).
        retryConfiguration: { maxRetries: 0, backoffStrategy: [], eventReceivers: {} } as { maxRetries: number } | null,
        processConfig: { environment: s.environment, maxHeapMemorySize: 512, jvmOptions: ["-Dtoken=hunter2"], processParameters: ["nogui"] },
        serviceId: {
          taskName: s.task,
          nameSplitter: "-",
          taskServiceId: s.nr,
          uniqueId: s.uniqueId,
          nodeUniqueId: s.node,
          environmentName: s.environment,
        },
      },
    };
  }

  call = async (c: RestCall): Promise<RestAnswer> => {
    const problem = relayCallProblem(c.method, c.path, { allowed: CONTROL_PAIRS });
    if (problem) throw new HostError("PATH_REFUSED", problem);
    this.calls.push(`${c.method} ${c.path}${c.query.target ? ` ${c.query.target}` : ""}`);
    if (this.down) throw new HostError("CLOUDNET_UNREACHABLE", "CloudNet's REST API cannot be reached");
    const answer = (status: number, body?: unknown): RestAnswer => ({
      status,
      contentType: "application/json",
      body: body === undefined ? "" : JSON.stringify(body),
    });
    const [, , , kind, name, what] = c.path.split("/");
    if (kind === "node") return answer(200, { nodeInfoSnapshot: { node: { uniqueId: this.node } } });
    if (kind === "task") {
      const task = this.tasks.get(name);
      return task ? answer(200, { name, ...task }) : answer(404);
    }
    if (kind === "cluster") {
      const line = (c.body as { command: string }).command;
      const set = /^tasks task (\S+) set maintenance (true|false)$/.exec(line);
      const create = /^create by (\S+) 1 --id (\d+) --node (\S+)$/.exec(line);
      if (set) {
        this.tasks.get(set[1])!.maintenance = this.stuckMaintenance || set[2] === "true";
        this.switched.push(`${set[1]} ${set[2]}`);
      } else if (create && create[3] === this.node && this.tasks.has(create[1])) {
        this.add(`${create[1]}-${create[2]}`, { running: false, autoDelete: true, node: create[3] });
      }
      return answer(200, { lines: [] });
    }
    if (name === "create") {
      this.posted.push(c.body);
      const { serviceId: id, retryConfiguration: retries } = c.body as ReturnType<FakeCloudnet["body"]>["configuration"];
      if (this.refuseConfiguration || retries?.maxRetries === 0) return answer(400);
      const made = this.add(`${id.taskName}-${id.taskServiceId}`, { running: false, autoDelete: true, node: id.nodeUniqueId });
      return answer(201, { state: "CREATED", creationId: "x", serviceInfo: this.body(made) });
    }
    const s = this.services.get(name);
    if (!s) return answer(404, { title: "Service Not Found" });
    if (!what) return answer(200, this.body(s));
    if (what === "logLines") return answer(200, { lines: s.log.slice(-65) });
    if (what === "command") {
      const { command } = c.body as { command: string };
      this.commands.push(command);
      await this.onCommand(command);
      if (s.running) {
        if (command === "save-off") s.saving = false;
        if (command === "save-on") s.saving = true;
        if (command === "save-all flush") {
          this.say(name, "[12:00:01 INFO]: Saving the game (this may take a moment!)");
          if (!s.mute) this.say(name, "[12:00:02 INFO]: Saved the game");
        }
        if ((command === "stop" || command === "end") && !s.deaf) this.stop(name);
      }
      return answer(204);
    }
    if (c.query.target === "start") {
      if (!this.refuseStart) this.start(s);
      return answer(204);
    }
    if (c.query.target !== "stop") return answer(400);
    this.stop(name);
    return answer(204);
  };
}
