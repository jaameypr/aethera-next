import { errorCode, HostError } from "../../errors";
import { RELAY_ALLOWED, type RelayPairs, type RestAnswer, type RestCall } from "../../protocol/cloudnet";
import { isServiceName } from "../../protocol/cloudnet-files";
import type { Following } from "../live-log";
import { RestRelay, type RestCredentials } from "../rest";
import { asCloudnetTakesIt } from "../service-configuration";

/**
 * What a backup or a restore asks of CloudNet, for one service by its name:
 * how it is, a line for its console, its log, start, stop, and whether
 * CloudNet may start services of its game mode by itself. These calls are
 * the runner's own. They go out with pairs of their own and are none the
 * panel can make: its list is RELAY_ALLOWED.
 *
 * As CloudNet 4.0.0-RC17 with module-rest 0.5.1 answers (tried on a node):
 *   - a service's lasting identity is its name; its uniqueId is a new one
 *     after a restart of the node, and a stopped static service is then in
 *     no list at all, while its folder stays;
 *   - stopped is "PREPARED", or 404 for one with autoDeleteOnStop. Its
 *     properties stay as they were, "Online" among them: they say nothing;
 *   - `restart` destroys a service with autoDeleteOnStop, so it is not used;
 *   - a command is answered 204 whether or not anything runs it;
 *   - the API has one thread, and cuts a call after 30 s: a stop over REST
 *     holds up every other call and ends in an error when it takes longer,
 *     while it goes on. A server told to stop on its own console stops
 *     cleanly and holds up nothing;
 *   - CloudNet's own delete follows links and empties what they name. No
 *     call here deletes anything.
 */

const NAME = "[A-Za-z0-9_~-][A-Za-z0-9_.~-]{0,119}";
export const CONTROL_PAIRS: RelayPairs = [
  ["GET", /^\/api\/v3\/node$/],
  ["GET", new RegExp(`^/api/v3/task/${NAME}$`)],
  ["GET", new RegExp(`^/api/v3/service/${NAME}$`)],
  ["GET", new RegExp(`^/api/v3/service/${NAME}/(logLines|liveLog)$`)],
  ["POST", new RegExp(`^/api/v3/service/${NAME}/command$`)],
  ["PATCH", new RegExp(`^/api/v3/service/${NAME}/lifecycle$`)],
  ["POST", /^\/api\/v3\/service\/create\/serviceConfig$/],
  // The node's own console, as the panel's console page uses it.
  ...RELAY_ALLOWED.filter(([method, path]) => method === "POST" && path.test("/api/v3/cluster/Node-1/command")),
];

/** Environments whose server takes save-off, save-all flush, save-on and stop. */
const SERVERS = new Set(["MINECRAFT_SERVER", "MODDED_MINECRAFT_SERVER"]);
/** Proxies that take `end`: Velocity as another word for shutdown, BungeeCord as its own. */
const PROXIES = new Set(["VELOCITY", "BUNGEECORD"]);

/** CloudNet cuts a call after 30 s; one may wait behind another. */
const CALL_TIMEOUT_MS = 40_000;
const CALL_MAX_MS = 90_000;

export interface ServiceFacts {
  name: string;
  /** This run of it, as CloudNet names it. */
  uniqueId: string;
  task: string;
  number: number;
  /** CloudNet's name of the node it is on. */
  node: string;
  static: boolean;
  /** CloudNet has a process for it, whether or not that is done starting. */
  running: boolean;
  /** When this run of it connected to CloudNet: another time is another run. -1: it has not yet. */
  connectedAt: number;
  /** It writes a world and takes the commands to stop doing so. */
  saves: boolean;
  /** What its own console takes to end it; null when the runner knows none. */
  stopWord: "stop" | "end" | null;
  /**
   * Its configuration as CloudNet gave it, to create it again when it went
   * with its stop. All of it, its variables and Java options included, which
   * may be secrets: it never leaves the runner and is never logged.
   */
  configuration: Record<string, unknown>;
}

/** Enough of a service to have CloudNet make it again under its name, where its folder is. */
export interface ServiceMade {
  task: string;
  number: number;
  node: string;
}

export interface TaskFacts {
  maintenance: boolean;
  /** How many of its services CloudNet keeps running by itself. */
  minServices: number;
}

/** The only lines ever sent to a server's console. */
export type ServerLine = "save-off" | "save-all flush" | "save-on" | "stop" | "end";

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function notRead(): Error {
  return new Error("CloudNet answered about the service with something the runner does not read");
}

export function readFacts(body: unknown): ServiceFacts {
  const service = record(body);
  const configuration = record(service?.configuration);
  const id = record(configuration?.serviceId);
  const environment = String(id?.environmentName ?? record(id?.environment)?.name);
  if (
    !service ||
    !configuration ||
    typeof service.lifeCycle !== "string" ||
    typeof id?.uniqueId !== "string" ||
    typeof id.taskName !== "string" ||
    typeof id.taskServiceId !== "number" ||
    typeof id.nodeUniqueId !== "string"
  ) {
    throw notRead();
  }
  return {
    name: `${id.taskName}${typeof id.nameSplitter === "string" ? id.nameSplitter : "-"}${id.taskServiceId}`,
    uniqueId: id.uniqueId,
    task: id.taskName,
    number: id.taskServiceId,
    node: id.nodeUniqueId,
    static: configuration.staticService === true,
    running: service.lifeCycle === "RUNNING",
    connectedAt: typeof service.connectedTime === "number" ? service.connectedTime : -1,
    saves: SERVERS.has(environment),
    stopWord: SERVERS.has(environment) ? "stop" : PROXIES.has(environment) ? "end" : null,
    configuration,
  };
}

/**
 * A task's name as CloudNet's console takes it. The console reads it as a
 * pattern: "a.b" would name "aXb" as well, so a dot is put in brackets.
 * null for a name with any other sign that could mean something.
 */
export function taskOnConsole(task: string): string | null {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/.test(task) ? task.replaceAll(".", "[.]") : null;
}

export class ServiceControl {
  constructor(private readonly relay: Pick<RestRelay, "call" | "follow">) {}

  /** To CloudNet's API on this node, with the runner's own user. */
  static to(restUrl: string, credentials: () => Promise<RestCredentials>): ServiceControl {
    return new ServiceControl(
      new RestRelay({
        baseUrl: restUrl,
        credentials,
        allowed: CONTROL_PAIRS,
        whole: true,
        timeoutMs: CALL_TIMEOUT_MS,
        callMaxMs: CALL_MAX_MS,
      }),
    );
  }

  private async call(call: Omit<RestCall, "query"> & { query?: Record<string, string> }): Promise<RestAnswer> {
    return this.relay.call({ query: {}, ...call });
  }

  private path(name: string, more = ""): string {
    if (!isServiceName(name)) throw new HostError("REFUSED", "Not a service's name");
    return `/api/v3/service/${name}${more}`;
  }

  private static json(answer: RestAnswer): unknown {
    try {
      return JSON.parse(answer.body);
    } catch {
      throw notRead();
    }
  }

  private static taken(answer: RestAnswer, what: string): void {
    if (answer.status < 200 || answer.status > 299) throw new Error(`CloudNet did not ${what} (it answered ${answer.status})`);
  }

  /** CloudNet's name of this node, asked each time: it may get another one when it joins a cluster. */
  async ownNode(): Promise<string> {
    const answer = await this.call({ method: "GET", path: "/api/v3/node" });
    ServiceControl.taken(answer, "say its own name");
    const id = record(record(record(ServiceControl.json(answer))?.nodeInfoSnapshot)?.node)?.uniqueId;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/.test(id)) throw notRead();
    return id;
  }

  /** The service as it is now; null when CloudNet has none of that name: then nothing of it runs. */
  async facts(name: string): Promise<ServiceFacts | null> {
    const answer = await this.call({ method: "GET", path: this.path(name) });
    if (answer.status === 404) return null;
    ServiceControl.taken(answer, "say how the service is");
    const facts = readFacts(ServiceControl.json(answer));
    if (facts.name !== name) throw notRead();
    return facts;
  }

  async command(name: string, command: ServerLine): Promise<void> {
    ServiceControl.taken(await this.call({ method: "POST", path: this.path(name, "/command"), body: { command } }), "take the command");
  }

  /** The last lines of its log: as many as CloudNet keeps (the install's SERVICE_LOG_LINES). */
  async logLines(name: string): Promise<string[]> {
    const answer = await this.call({ method: "GET", path: this.path(name, "/logLines") });
    ServiceControl.taken(answer, "give the service's log");
    const lines = record(ServiceControl.json(answer))?.lines;
    if (!Array.isArray(lines)) throw notRead();
    return lines.filter((line): line is string => typeof line === "string");
  }

  /** Each line of its log from now on, as it comes; null where CloudNet does not say them. */
  async follow(name: string, onLine: (line: string) => void): Promise<Following | null> {
    return this.relay.follow(this.path(name, "/liveLog"), onLine);
  }

  /**
   * The last resort: CloudNet ends the process itself when it takes too
   * long. Its answer may not come in time while it still does so, so
   * whether the service stopped is asked after it (facts).
   */
  async force(name: string): Promise<void> {
    await this.call({ method: "PATCH", path: this.path(name, "/lifecycle"), query: { target: "stop" } });
  }

  async start(name: string): Promise<void> {
    ServiceControl.taken(
      await this.call({ method: "PATCH", path: this.path(name, "/lifecycle"), query: { target: "start" } }),
      "start the service",
    );
  }

  private async console(command: string): Promise<void> {
    const node = await this.ownNode();
    ServiceControl.taken(await this.call({ method: "POST", path: `/api/v3/cluster/${node}/command`, body: { command } }), "take the command");
  }

  /** The service's game mode; null when there is none of that name. */
  async task(task: string): Promise<TaskFacts | null> {
    const answer = await this.call({ method: "GET", path: `/api/v3/task/${task}` });
    if (answer.status === 404) return null;
    ServiceControl.taken(answer, "say how the game mode is");
    const facts = record(ServiceControl.json(answer));
    if (typeof facts?.maintenance !== "boolean" || typeof facts.minServiceCount !== "number") throw notRead();
    return { maintenance: facts.maintenance, minServices: facts.minServiceCount };
  }

  /**
   * Switches a game mode's maintenance. By the console's command, which sets
   * this one thing: over the API a game mode is only written as a whole, and
   * would undo what somebody else changed in it meanwhile.
   */
  async setMaintenance(task: string, on: boolean): Promise<void> {
    const name = taskOnConsole(task);
    if (name === null) throw new Error("The game mode's name is none CloudNet's console takes as it is");
    await this.console(`tasks task ${name} set maintenance ${on}`);
    const now = await this.task(task);
    if (now && now.maintenance !== on) throw new Error(`CloudNet did not switch the game mode's maintenance ${on ? "on" : "off"}`);
  }

  /**
   * Has CloudNet make the service again that went when it stopped, under its
   * name and on this node, not started: from its own configuration, or by
   * the console's command, which takes a number and a node as well. False
   * when its game mode is gone: then there is nothing to make it from.
   */
  async createAgain(name: string, made: ServiceMade, configuration: Record<string, unknown> | null): Promise<boolean> {
    if (configuration) {
      const answer = await this.call({ method: "POST", path: "/api/v3/service/create/serviceConfig", body: asCloudnetTakesIt(configuration) }).catch((err: unknown) => {
        // Larger than a call may be: the command needs none of it.
        if (errorCode(err) === "TOO_LARGE") return null;
        throw err;
      });
      if (answer && answer.status >= 200 && answer.status < 300 && (await this.facts(name))) return true;
    }
    if ((await this.task(made.task)) === null) return false;
    const task = taskOnConsole(made.task) === made.task ? made.task : null;
    if (task === null || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/.test(made.node)) throw new Error("CloudNet did not make the service again after its stop");
    await this.console(`create by ${task} 1 --id ${made.number} --node ${made.node}`);
    if (!(await this.facts(name))) throw new Error("CloudNet did not make the service again after its stop");
    return true;
  }
}
