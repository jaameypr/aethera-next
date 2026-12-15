import "server-only";

import { isHostError } from "@/host/errors";
import { CONSOLE_COMMAND_MAX, isCloudnetCommand, serviceCommandProblem } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { CloudnetAnswerError } from "./cloudnet-client";
import type { ReadLines } from "./console-feed";
import { CONSOLE_COMMANDS_PER_MINUTE, withinLimit } from "./console.service";
import type { NetworkAccess } from "./network-access";
import { nodeOfNetwork } from "./network-nodes";
import { serviceOf } from "./network-state";
import { serviceGone, serviceLogLines, serviceNow, takesCommands, writeToService } from "./service-client";
import { assertStillAllowed, certainlyNotDone, markEntry, writeEntry } from "./service-log";
import { isServiceName } from "./service-names";
import type { NetworkServiceState } from "./state-types";

/**
 * The console of one service (#59): its last lines, and one line for it. This
 * is the Minecraft server's or the proxy's own console, not the node's
 * (console.service.ts): a command goes to the one service it was typed for
 * and to no other place, and CloudNet's own command on a proxy, which would
 * run on the node, is refused.
 *
 * Every command is in the network's log with its full text, by an entry that
 * is written before it is sent. What it answers shows in the service's log.
 */

export interface FoundService {
  service: NetworkServiceState;
  /** The connected node to ask about it. */
  nodeId: string;
}

/**
 * The service of this network by its name, and the node to ask about it. 404
 * SERVICE_GONE when there is none. `run` is the uniqueId the user's page
 * shows: a rotating one of another id is its successor, which is not what
 * the user sees. A static one is the same service whatever its id.
 */
export async function findService(access: NetworkAccess, name: string, run?: unknown): Promise<FoundService> {
  const found = isServiceName(name) ? await serviceOf(access.id, name) : null;
  if (!found || isSuccessor(found.service, run)) throw serviceGone();
  return found;
}

export function isSuccessor(service: Pick<NetworkServiceState, "static" | "uniqueId">, run: unknown): boolean {
  return run !== undefined && !service.static && service.uniqueId !== run;
}

/**
 * Reads the last lines of this run of a service, for a feed that asks again
 * and again. After a failure the service is looked up anew: its cluster may
 * have another node to ask. It is gone once its name leads to no service, or
 * to another run.
 */
export function serviceReader(networkId: string, { service, nodeId }: FoundService): ReadLines {
  let ask: string | null = nodeId;
  return async () => {
    if (ask === null) {
      const found = await serviceOf(networkId, service.name);
      if (found?.service.uniqueId !== service.uniqueId) throw serviceGone();
      ask = found.nodeId;
    }
    const node = ask;
    ask = null;
    const lines = await serviceLogLines(node, service.uniqueId);
    ask = node;
    return lines;
  };
}

/** The last lines of a service's console, as it wrote them: for the page to make plain. */
export async function networkServiceLog(access: NetworkAccess, name: string): Promise<string[]> {
  const { service, nodeId } = await findService(access, name);
  return serviceLogLines(nodeId, service.uniqueId);
}

/** A command a service's console does not take. `reason`: more than one plain line, or CloudNet's own command. */
export class ServiceCommandRefused extends HttpError {
  constructor(
    readonly reason: "lines" | "cloudnet",
    message: string,
  ) {
    super(400, message, "COMMAND_REFUSED");
    this.name = "ServiceCommandRefused";
  }
}

const codeOf = (err: unknown): string | undefined => (err instanceof HttpError || isHostError(err) ? err.code : undefined);

/**
 * Gives a service of the network one line, for a user who passed
 * network.console there. `raw` and `run` (findService) are as the browser
 * sent them.
 *
 * 400 COMMAND_INVALID for what is no command at all, 429 COMMAND_LIMIT for
 * one too many in a minute, and 404 for a service that is not here: none
 * leaves an entry. Every other outcome has one.
 */
export async function runServiceCommand(
  access: NetworkAccess,
  actorId: string,
  name: string,
  raw: unknown,
  run?: unknown,
): Promise<{ outcome: "sent" | "unknown" }> {
  if (typeof raw !== "string" || raw.length > CONSOLE_COMMAND_MAX || raw.trim() === "") {
    throw new HttpError(400, `A command is a text of 1 to ${CONSOLE_COMMAND_MAX} characters`, "COMMAND_INVALID");
  }
  if (!withinLimit(`${access.id}:${actorId}`)) {
    throw new HttpError(429, `At most ${CONSOLE_COMMANDS_PER_MINUTE} commands a minute`, "COMMAND_LIMIT");
  }
  const { service, nodeId } = await findService(access, name, run);
  const node = await nodeOfNetwork(access, service.nodeId ?? nodeId);
  const details = {
    service: service.name,
    task: service.task,
    static: service.static,
    nodeId: node.id,
    nodeName: node.name,
    command: raw,
  };
  const refuse = async (reason: string, error: HttpError): Promise<never> => {
    await writeEntry(access, "NETWORK_SERVICE_COMMAND", actorId, { ...details, outcome: "refused", reason });
    throw error;
  };

  const problem = serviceCommandProblem(raw);
  if (problem) {
    const reason = isCloudnetCommand(raw) ? "cloudnet" : "lines";
    return refuse(reason, new ServiceCommandRefused(reason, problem));
  }
  // CloudNet answers 204 for a service that does not run, too, and nobody reads the line.
  if (!takesCommands(await serviceNow(nodeId, service.uniqueId))) {
    return refuse("stopped", new HttpError(409, "The service does not run", "SERVICE_NOT_RUNNING"));
  }

  const entry = await writeEntry(access, "NETWORK_SERVICE_COMMAND", actorId, { ...details, outcome: "requested" });
  let sent = false;
  try {
    await assertStillAllowed(access, actorId, "network.console", nodeId);
    sent = true;
    await writeToService(nodeId, service.uniqueId, raw);
    return { outcome: "sent" };
  } catch (err) {
    const code = codeOf(err);
    const answered = err instanceof CloudnetAnswerError ? err.answered?.status : undefined;
    if (!sent || certainlyNotDone(code) || (answered !== undefined && answered < 500)) {
      await markEntry(entry, { outcome: "refused", reason: sent ? "node" : "access" });
      throw err;
    }
    console.warn("[networks] Whether a service got its command is not known:", err);
    return { outcome: "unknown" };
  }
}
