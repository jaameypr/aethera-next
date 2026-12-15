import "server-only";

import { CREATE_SERVICE_PATH, servicePath, type RestAnswer, type RestCall } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { assertSuccess, CloudnetAnswerError, consoleCall, linesOf, readJson } from "./cloudnet-client";
import { parseClusterNodes, parseServices, type SaidService } from "./cloudnet-parse";
import { CONSOLE_LINES_MAX } from "./console-text";

/**
 * What the panel asks CloudNet about one service (#59), through the relay of
 * a node of its cluster. A service is named by its uniqueId, never by its
 * name: a rotating one that ended has a successor of the same name, which
 * must not get what was meant for it.
 *
 * As module-rest 0.5.1 of CloudNet 4.0.0-RC17 answers: a change is answered
 * 204 also when there was nothing to change, and a command 204 also when the
 * service does not run and nobody reads it. So the caller looks first.
 */

export const serviceGone = () => new HttpError(404, "This network has no such service now", "SERVICE_GONE");

/** The answer to a call for one service; CloudNet's 404 says that it has ended. */
async function ask(nodeId: string, call: RestCall): Promise<RestAnswer> {
  const answer = await consoleCall(nodeId, call);
  if (answer.status === 404) throw serviceGone();
  return answer;
}

const get = (path: string): RestCall => ({ method: "GET", path, query: {} });

/** A service as CloudNet has it right now. */
export interface ServiceNow extends SaidService {
  /** What runs in it, by CloudNet's name: "MINECRAFT_SERVER", "VELOCITY", …; null when it does not say. */
  environment: string | null;
  /**
   * CloudNet made it and did not start it yet, or it has stopped. Only then
   * does a start do something: CloudNet takes one for a service that runs as
   * well, also while its server still comes up, and does nothing.
   */
  prepared: boolean;
}

function environmentOf(said: unknown): string | null {
  const name = (said as { configuration?: { serviceId?: { environmentName?: unknown } | null } | null } | null)?.configuration?.serviceId?.environmentName;
  return typeof name === "string" ? name : null;
}

/**
 * The service as CloudNet has it right now, by its lifecycle alone (what a
 * plugin says of it plays no part): `starting` until it runs.
 */
export async function serviceNow(nodeId: string, uniqueId: string): Promise<ServiceNow> {
  const said = readJson(await ask(nodeId, get(servicePath(uniqueId))));
  const service = parseServices({ services: [said] }, false)?.[0];
  if (!service || service.uniqueId !== uniqueId) throw new CloudnetAnswerError("CloudNet answered with something that is not this service");
  const { lifeCycle } = said as { lifeCycle?: unknown };
  return { ...service, environment: environmentOf(said), prepared: lifeCycle === "PREPARED" };
}

/**
 * The command that ends what runs in a service, by CloudNet's name of it.
 * Minestom is left out: it has no command of its own.
 */
const STOP_COMMANDS: Readonly<Record<string, string>> = {
  MINECRAFT_SERVER: "stop",
  MODDED_MINECRAFT_SERVER: "stop",
  LIMBO_LOOHP: "stop",
  NUKKIT: "stop",
  VELOCITY: "shutdown",
  BUNGEECORD: "end",
  WATERDOG_PE: "end",
};

/** How this service is asked to stop right now; null when it takes no command, or the panel does not know which. */
export function stopCommandOf(service: ServiceNow): string | null {
  if (!takesCommands(service) || service.environment === null) return null;
  return Object.hasOwn(STOP_COMMANDS, service.environment) ? STOP_COMMANDS[service.environment] : null;
}

/** Whether a service takes a line on its console: its process is there, and its wrapper answers. */
export function takesCommands(service: Pick<SaidService, "phase" | "startedAt">): boolean {
  return service.phase !== "stopped" && service.startedAt !== null;
}

/** The last lines of a service's console, oldest first, as it wrote them (CloudNet keeps SERVICE_LOG_LINES, set at the install, and drops their colours). */
export async function serviceLogLines(nodeId: string, uniqueId: string): Promise<string[]> {
  return linesOf(await ask(nodeId, get(servicePath(uniqueId, "logLines")))).slice(-CONSOLE_LINES_MAX);
}

/**
 * Starts or stops a service. A stop waits for the process to end and kills it
 * after CloudNet's timeout; until then this node's CloudNet answers nothing
 * else, and it cuts the call itself after 30 s, though the stop goes on.
 */
export async function setLifecycle(nodeId: string, uniqueId: string, target: "start" | "stop"): Promise<void> {
  assertSuccess(await ask(nodeId, { method: "PATCH", path: servicePath(uniqueId, "lifecycle"), query: { target } }));
}

/** Writes one line to a service's console. What it answers is in its log only. */
export async function writeToService(nodeId: string, uniqueId: string, command: string): Promise<void> {
  assertSuccess(await ask(nodeId, { method: "POST", path: servicePath(uniqueId, "command"), query: {}, body: { command } }));
}

/** A task as the start of a service needs it. */
export interface TaskNow {
  name: string;
  static: boolean;
  /** Between the task's name and a service's number. */
  splitter: string;
  /** CloudNet's uniqueIds of the nodes it may run on; none named means any. */
  nodes: string[];
}

/** What CloudNet would make the next service of a task with: the task, the services it has, and the nodes of the cluster. */
export interface TaskSituation {
  /** null: there is no such task. */
  task: TaskNow | null;
  services: SaidService[];
  clusterNodes: string[];
}

function taskOf(answer: unknown, name: string): TaskNow | null {
  const tasks = (answer as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(tasks)) throw new CloudnetAnswerError("CloudNet answered without any tasks");
  const task = tasks.find((one): one is Record<string, unknown> => one !== null && typeof one === "object" && one.name === name);
  if (!task) return null;
  const nodes = Array.isArray(task.associatedNodes) ? task.associatedNodes : [];
  return {
    name,
    static: task.staticServices === true,
    splitter: typeof task.nameSplitter === "string" ? task.nameSplitter : "-",
    nodes: nodes.filter((node): node is string => typeof node === "string"),
  };
}

export async function taskSituation(nodeId: string, task: string): Promise<TaskSituation> {
  const services = parseServices(readJson(await consoleCall(nodeId, get("/api/v3/service"))), false);
  const cluster = parseClusterNodes(readJson(await consoleCall(nodeId, get("/api/v3/cluster"))));
  if (!services || !cluster) throw new CloudnetAnswerError("CloudNet answered without its services or its nodes");
  return {
    task: taskOf(readJson(await consoleCall(nodeId, get("/api/v3/task"))), task),
    services,
    clusterNodes: cluster.map((node) => node.cloudnetNode),
  };
}

/**
 * Starts a service that was just made, if CloudNet left it as it was: with
 * the start in the order to make it, it does that now and then, and a second
 * word starts it. Best effort: it was made, whatever becomes of this.
 */
export async function startIfLeft(nodeId: string, uniqueId: string): Promise<void> {
  try {
    if ((await serviceNow(nodeId, uniqueId)).prepared) await setLifecycle(nodeId, uniqueId, "start");
  } catch (err) {
    console.warn("[networks] Whether a service that was made also starts could not be seen:", err);
  }
}

/**
 * Makes the next service of a task and starts it: CloudNet gives it the
 * lowest number that is free. Answers the service, or null when CloudNet
 * made none (no node takes it now).
 */
export async function createService(nodeId: string, task: string): Promise<SaidService | null> {
  const answer = await consoleCall(nodeId, { method: "POST", path: CREATE_SERVICE_PATH, query: { start: "true" }, body: { taskName: task } });
  // The task was deleted since it was looked at.
  if (answer.status === 404) throw serviceGone();
  const said = readJson(answer) as { state?: unknown; serviceInfo?: unknown } | null;
  if (said?.state !== "CREATED") return null;
  const made = parseServices({ services: [said.serviceInfo] }, false)?.[0];
  if (!made) throw new CloudnetAnswerError("CloudNet did not name the service it made");
  return made;
}
