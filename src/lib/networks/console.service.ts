import "server-only";

import { isHostError } from "@/host/errors";
import { CONSOLE_COMMAND_MAX, consoleCommandProblem, isRestCommand } from "@/host/protocol/cloudnet";
import { HttpError, INTERNAL_ERROR, INTERNAL_ERROR_TEXT } from "@/lib/api/errors";
import { ProjectLogModel } from "@/lib/db/models/project-log";
import { cloudnetCommand } from "./cloudnet-client";
import { consoleNoteFor, dialogHintFor, opensTask, type ConsoleNote, type DialogHint } from "./console-dialogs";
import { consoleAnswer } from "./console-text";
import { assertNetworkPermission, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { nodeOfNetwork, type NetworkNodeRow } from "./network-nodes";
import { getNetworkState } from "./network-state";

/**
 * The commands of a network's node console (#57). A CloudNet console is code
 * execution on the node as the user `cloudnet` (a task names the java it
 * starts), so a command is for network.node-console only, and:
 *
 *   - every command is in the network's log with its full text, by one
 *     entry, and that entry is written before anything is sent: no entry, no
 *     command. Two kinds of attempt leave none, and nothing of them is sent:
 *     one past CONSOLE_COMMANDS_PER_MINUTE, and, while a command runs, every
 *     further one after the first;
 *   - the actor's right is looked at again right before it is sent: the
 *     route looked once, and the node may take a while to say its name;
 *   - a dialog command gets a hint and a command of the REST module is
 *     refused (by the runner on its own as well; defence in depth, not a
 *     boundary: isRestCommand): neither is sent;
 *   - one command at a time per user and network, and none is sent twice: a
 *     command whose end the panel does not know is told as such.
 *
 * The entry's `outcome` is "requested", "hint" or "refused". A command that
 * was asked for and then certainly did not go out, or was not taken by the
 * node, has its entry set to "refused", with the reason.
 */

export type ConsoleOutcome =
  /** `cut`: it was longer than what is shown (consoleAnswer). */
  | { kind: "lines"; lines: string[]; cut?: true; note?: ConsoleNote }
  | { kind: "hint"; hint: DialogHint }
  /** It was sent, and the panel does not know whether it has ended. */
  | { kind: "unknown" };

/** Why a command was refused, in its entry. */
type RefusedFor = "lines" | "rest" | "busy" | "offline" | "access" | "node";

/** A command the console does not take: more than one plain line, or one of the REST module. */
export class CommandRefused extends HttpError {
  constructor(
    readonly reason: "lines" | "rest",
    message: string,
  ) {
    super(400, message, "COMMAND_REFUSED");
    this.name = "CommandRefused";
  }
}

const offline = () => new HttpError(409, "The node is offline: the command was not sent", "NODE_OFFLINE");

/** Failures after which CloudNet certainly did not get the command: the runner, or CloudNet's login, refused it. */
const NOT_TAKEN = new Set(["RUNNER_TOO_OLD", "REFUSED", "REST_AUTH_FAILED", "WRONG_ROLE"]);
/** The right to the console is gone. */
const NO_ACCESS = new Set(["NETWORK_NOT_FOUND", "NETWORK_FORBIDDEN", "NODE_NOT_FOUND"]);

const codeOf = (err: unknown): string | undefined =>
  err instanceof HttpError || isHostError(err) ? err.code : undefined;

/**
 * The node, if the user may use its console now: asked again from the
 * records, for a command that is about to be sent and for a stream that
 * stays open. Throws 404 or 403 as the route would: no access to this
 * network any more (its key may be another network's by now), no
 * network.node-console, or the node is not in it.
 */
export async function assertConsoleAccess(access: NetworkAccess, actorId: string, nodeId: string): Promise<NetworkNodeRow> {
  const now = await assertNetworkPermission(access.key, actorId, "network.node-console");
  if (now.id !== access.id) throw new HttpError(404, "Network not found", "NETWORK_NOT_FOUND");
  return nodeOfNetwork(now, nodeId);
}

/** Commands a user gives a network's nodes in a minute, at most: what a person types, and more. */
export const CONSOLE_COMMANDS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;

declare global {
  var aetheraConsoleCommands: Map<string, { refusedOne: boolean }> | undefined;
  var aetheraConsoleCounts: Map<string, { since: number; count: number }> | undefined;
}

/** Whose command is under way, by network and user, and whether another was refused (and logged) beside it. */
function underWay(): Map<string, { refusedOne: boolean }> {
  return (globalThis.aetheraConsoleCommands ??= new Map());
}

/** How many commands came in the running minute, by network and user; the oldest minute is the first. */
function counts(): Map<string, { since: number; count: number }> {
  return (globalThis.aetheraConsoleCounts ??= new Map());
}

/** For tests: no command is under way, and none was given. */
export function forgetConsoleLocks(): void {
  underWay().clear();
  counts().clear();
}

/**
 * Counts one more command, and says whether it is within the limit. Every
 * attempt counts, a refused one too: each costs an entry in the log. Minutes
 * that are over are dropped as a new one begins, so what is kept is never
 * more than who gave a command in the last one.
 */
export function withinLimit(key: string): boolean {
  const now = Date.now();
  const over = (minute: { since: number }) => now - minute.since >= MINUTE_MS || now < minute.since;
  const minute = counts().get(key);
  if (minute && !over(minute)) return ++minute.count <= CONSOLE_COMMANDS_PER_MINUTE;
  for (const [other, theirs] of counts()) {
    if (!over(theirs)) break;
    counts().delete(other);
  }
  // Set anew, so that it goes to the end.
  counts().delete(key);
  counts().set(key, { since: now, count: 1 });
  return true;
}

/**
 * Counts a change of a service, or a kick or a send of a player, and throws
 * 429 ACTION_LIMIT for one too many in a minute: each is an entry in the log
 * and an order to CloudNet. As many as commands, in a count of their own.
 */
export function assertWithinChangeLimit(networkId: string, actorId: string): void {
  if (withinLimit(`change:${networkId}:${actorId}`)) return;
  throw new HttpError(429, `At most ${CONSOLE_COMMANDS_PER_MINUTE} changes a minute`, "ACTION_LIMIT");
}

/**
 * Gives a node of the network one console command, for a user who passed
 * network.node-console there. `nodeId` and `raw` are as the browser sent
 * them.
 *
 * 400 COMMAND_INVALID for what is no command at all, 429 COMMAND_LIMIT for
 * one too many in a minute, and 404 for a node that is not this network's:
 * none leaves an entry. Every other outcome has its entry: 400
 * COMMAND_REFUSED (with the reason), 409 COMMAND_BUSY (the first beside a
 * running command), 409 NODE_OFFLINE, a hint, and a command that was sent.
 */
export async function runConsoleCommand(
  access: NetworkAccess,
  actorId: string,
  nodeId: unknown,
  raw: unknown,
): Promise<ConsoleOutcome> {
  if (typeof raw !== "string" || raw.length > CONSOLE_COMMAND_MAX || raw.trim() === "") {
    throw new HttpError(400, `A command is a text of 1 to ${CONSOLE_COMMAND_MAX} characters`, "COMMAND_INVALID");
  }
  const mine = `${access.id}:${actorId}`;
  if (!withinLimit(mine)) {
    throw new HttpError(429, `At most ${CONSOLE_COMMANDS_PER_MINUTE} commands a minute`, "COMMAND_LIMIT");
  }
  const node = await nodeOfNetwork(access, nodeId as string);

  const details = {
    networkId: access.id,
    networkKey: access.key,
    networkName: access.name,
    nodeId: node.id,
    nodeName: node.name,
    command: raw,
  };
  /** Writes the command's entry; its id. Without one, nothing is sent. */
  const log = async (outcome: Record<string, unknown>): Promise<string> => {
    try {
      return await logNetworkAction(access.id, "NETWORK_CONSOLE_COMMAND", actorId, { ...details, ...outcome });
    } catch (err) {
      console.error("[networks] A console command could not be logged, so it was not sent:", err);
      throw new HttpError(500, INTERNAL_ERROR_TEXT, INTERNAL_ERROR);
    }
  };
  const refuse = async (reason: RefusedFor, error: HttpError): Promise<never> => {
    await log({ outcome: "refused", reason });
    throw error;
  };

  const running = underWay().get(mine);
  if (running) {
    const busy = new HttpError(409, "Your last command is still waiting for its answer", "COMMAND_BUSY");
    // One entry says it; a client that asks again and again does not fill the log.
    if (running.refusedOne) throw busy;
    running.refusedOne = true;
    return refuse("busy", busy).catch((err: unknown) => {
      // The entry was not written: the next one is.
      if (err !== busy) running.refusedOne = false;
      throw err;
    });
  }
  underWay().set(mine, { refusedOne: false });
  try {
    const problem = consoleCommandProblem(raw);
    if (problem) {
      const reason = isRestCommand(raw) ? "rest" : "lines";
      return await refuse(reason, new CommandRefused(reason, problem));
    }
    const hint = dialogHintFor(raw);
    if (hint) {
      await log({ outcome: "hint", hint: hint.id });
      return { kind: "hint", hint };
    }
    if (!node.online) return await refuse("offline", offline());

    const entry = await log({ outcome: "requested" });
    return await send(access, actorId, node.id, raw, entry);
  } finally {
    underWay().delete(mine);
  }
}

/** Sends a command whose entry is written, and says how it ended. */
async function send(
  access: NetworkAccess,
  actorId: string,
  nodeId: string,
  command: string,
  entry: string,
): Promise<ConsoleOutcome> {
  let sent = false;
  try {
    const lines = await cloudnetCommand(nodeId, command, async () => {
      // Asked again for a second try: the first one reached no node.
      sent = false;
      const node = await assertConsoleAccess(access, actorId, nodeId);
      if (!node.online) throw offline();
      sent = true;
    });
    const note = await noteFor(access, command);
    const answer = consoleAnswer(lines);
    return { kind: "lines", lines: answer.lines, ...(answer.cut ? { cut: true } : {}), ...(note ? { note } : {}) };
  } catch (err) {
    const code = codeOf(err);
    if (!sent) {
      const away = code === "HOST_UNREACHABLE" || code === "NODE_OFFLINE";
      await notSent(entry, away ? "offline" : code !== undefined && NO_ACCESS.has(code) ? "access" : "node");
      throw away ? offline() : err;
    }
    if (code !== undefined && NOT_TAKEN.has(code)) {
      await notSent(entry, "node");
      throw err;
    }
    // CloudNet's own error is its answer.
    if (code === "CLOUDNET_ANSWER") throw err;
    // No answer in time, the node or its connection gone, an answer the
    // panel cannot read: it may have run, or run still. Never sent again.
    if (code === undefined) console.warn("[networks] The end of a console command is not known:", err);
    return { kind: "unknown" };
  }
}

/**
 * What the page says under this command's answer. The network's tasks are
 * asked for only where they tell a proxy from a server. The command has run
 * by now, so whatever goes wrong here costs no more than the note.
 */
async function noteFor(access: NetworkAccess, command: string): Promise<ConsoleNote | null> {
  try {
    return consoleNoteFor(command, opensTask(command) ? (await getNetworkState(access.id)).tasks : []);
  } catch (err) {
    console.warn("[networks] What to say about a console command could not be found out:", err);
    return null;
  }
}

/** The command of this entry did not reach CloudNet: the entry says so. Should that fail, it stays as "requested", the safe side. */
async function notSent(entry: string, reason: RefusedFor): Promise<void> {
  try {
    await ProjectLogModel.updateOne({ _id: entry }, { $set: { "details.outcome": "refused", "details.reason": reason } });
  } catch (err) {
    console.warn("[networks] The entry of a console command that was not sent could not be marked:", err);
  }
}
