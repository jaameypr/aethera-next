import "server-only";

import { isHostError } from "@/host/errors";
import { CLOUDNET_NODE_ID, consoleCommandPath, type RestAnswer, type RestCall } from "@/host/protocol/cloudnet";
import { HttpError } from "@/lib/api/errors";
import { cloudnetRest } from "@/lib/nodes/cloudnet.service";
import { CONSOLE_LINES_MAX, sanitizeConsoleLine } from "./console-text";

/**
 * What the panel asks of a node's CloudNet (#57), through the relay of the
 * node's runner: the node's own id, its log lines, and one console command.
 * What CloudNet says is checked for its shape here and is otherwise its own:
 * whoever shows it makes it plain text first (sanitizeConsoleLine).
 *
 * As module-rest 0.5.1 of CloudNet 4.0.0-RC17 answers.
 */

/** The log's lines with their time and level; its colours go when a line is made plain. */
export const CONSOLE_LOG_FORMAT = "ansi" as const;

const REASON_MAX = 200;

/** CloudNet answered with an error, or with something this panel does not read. */
export class CloudnetAnswerError extends HttpError {
  constructor(
    message: string,
    /** The error it answered with: its status, and its own words as plain text ("" for none). None for an answer the panel does not read. */
    readonly answered?: { status: number; said: string },
  ) {
    super(502, message, "CLOUDNET_ANSWER");
    this.name = "CloudnetAnswerError";
  }
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** The field `name` of an object; undefined for anything else. */
function field(value: unknown, name: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
}

/** Throws a CloudnetAnswerError for a status that is no success, with the title or detail CloudNet gave. */
export function assertSuccess(answer: RestAnswer): void {
  if (answer.status >= 200 && answer.status <= 299) return;
  const body = parsed(answer.body);
  const text = [field(body, "title"), field(body, "detail")].find((v) => typeof v === "string" && v.trim() !== "");
  const said = sanitizeConsoleLine(text).trim().slice(0, REASON_MAX);
  throw new CloudnetAnswerError(`CloudNet answered ${answer.status}${said ? `: ${said}` : ""}`, { status: answer.status, said });
}

/** CloudNet's answer as JSON. A status that is no success, and no JSON, are a CloudnetAnswerError. */
export function readJson(answer: RestAnswer): unknown {
  assertSuccess(answer);
  const body = parsed(answer.body);
  if (body === undefined) throw new CloudnetAnswerError("CloudNet answered with something that is not JSON");
  return body;
}

/** The texts of the answer's `lines`. */
export function linesOf(answer: RestAnswer): string[] {
  const lines = field(readJson(answer), "lines");
  if (!Array.isArray(lines)) throw new CloudnetAnswerError("CloudNet answered without any lines");
  return lines.filter((line): line is string => typeof line === "string");
}

/**
 * A call that only a runner from #57 on takes. An older one refuses its path
 * by itself: told as what to do about it.
 */
export async function consoleCall(nodeId: string, call: RestCall): Promise<RestAnswer> {
  try {
    return await cloudnetRest(nodeId, call);
  } catch (err) {
    if (isHostError(err) && err.code === "PATH_REFUSED") {
      throw new HttpError(
        409,
        "This node's runner does not know the CloudNet console yet. Update it under Admin → Nodes.",
        "RUNNER_TOO_OLD",
      );
    }
    throw err;
  }
}

declare global {
  var aetheraCloudnetIdentities: Map<string, string> | undefined;
}

/** Each node's uniqueId in its cluster, as it said it; kept for the process. */
function identities(): Map<string, string> {
  return (globalThis.aetheraCloudnetIdentities ??= new Map());
}

/** The node's uniqueId in its CloudNet cluster, which a command's path names. Asked once per node. */
export async function cloudnetIdentity(nodeId: string): Promise<string> {
  const known = identities().get(nodeId);
  if (known !== undefined) return known;
  const info = readJson(await cloudnetRest(nodeId, { method: "GET", path: "/api/v3/node", query: {} }));
  const id = field(field(field(info, "nodeInfoSnapshot"), "node"), "uniqueId");
  if (typeof id !== "string" || !CLOUDNET_NODE_ID.test(id)) {
    throw new CloudnetAnswerError("CloudNet did not name the node in a way the panel can use");
  }
  identities().set(nodeId, id);
  return id;
}

/** The node is asked for its id again: it got another when it joined a cluster. Without one (for tests): every node. */
export function forgetCloudnetIdentities(nodeId?: string): void {
  if (nodeId === undefined) identities().clear();
  else identities().delete(nodeId);
}

/** The node's last log lines (CloudNet keeps 128), oldest first, as CloudNet wrote them. */
export async function cloudnetLogLines(nodeId: string): Promise<string[]> {
  const answer = await consoleCall(nodeId, {
    method: "GET",
    path: "/api/v3/node/logLines",
    query: { format: CONSOLE_LOG_FORMAT },
  });
  return linesOf(answer).slice(-CONSOLE_LINES_MAX);
}

/**
 * Gives the node one console command, and answers with the lines CloudNet
 * wrote for it (they are in its log nowhere else).
 *
 * `beforeSend` runs each time right before the command goes out, once
 * everything it needs is known; if it throws, the command is not sent. A 404
 * means that no node of that id took it (CloudNet was set up anew): the id
 * is asked for again and the command sent once more. Nothing else is sent
 * again: a command may have run, and may not bear running twice.
 */
export async function cloudnetCommand(
  nodeId: string,
  command: string,
  beforeSend?: () => Promise<void>,
): Promise<string[]> {
  for (let tries = 0; ; tries++) {
    const path = consoleCommandPath(await cloudnetIdentity(nodeId));
    await beforeSend?.();
    const answer = await consoleCall(nodeId, { method: "POST", path, query: {}, body: { command } });
    if (answer.status !== 404 || tries > 0) return linesOf(answer);
    identities().delete(nodeId);
  }
}
