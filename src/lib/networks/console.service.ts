import "server-only";

import { isHostError } from "@/host/errors";
import { CONSOLE_COMMAND_MAX, consoleCommandProblem, isRestCommand } from "@/host/protocol/cloudnet";
import { HttpError, INTERNAL_ERROR, INTERNAL_ERROR_TEXT } from "@/lib/api/errors";
import { ProjectLogModel } from "@/lib/db/models/project-log";
import { cloudnetCommand } from "./cloudnet-client";
import { consoleNoteFor, dialogHintFor, type ConsoleNoteId, type DialogHint } from "./console-dialogs";
import { CONSOLE_LINES_MAX, sanitizeConsoleLine } from "./console-text";
import { assertNetworkPermission, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { nodeOfNetwork, type NetworkNodeRow } from "./network-nodes";

/**
 * The commands of a network's node console (#57). A CloudNet console is code
 * execution on the node as the user `cloudnet` (a task names the java it
 * starts), so a command is for network.node-console only, and:
 *
 *   - every command is in the network's log with its full text, by one
 *     entry, and that entry is written before anything is sent: no entry, no
 *     command;
 *   - the actor's right is looked at again right before it is sent: the
 *     route looked once, and the node may take a while to say its name;
 *   - a dialog command gets a hint and a command of the REST module is
 *     refused (the runner refuses that one on its own as well): neither is
 *     sent;
 *   - one command at a time per user and network, and none is sent twice: a
 *     command whose end the panel does not know is told as such.
 *
 * The entry's `outcome` is "requested", "hint" or "refused". A command that
 * was asked for and then certainly did not go out, or was not taken by the
 * node, has its entry set to "refused", with the reason.
 */

export type ConsoleOutcome =
  | { kind: "lines"; lines: string[]; note?: ConsoleNoteId }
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

declare global {
  var aetheraConsoleCommands: Set<string> | undefined;
}

/** Whose command is under way, by network and user. */
function underWay(): Set<string> {
  return (globalThis.aetheraConsoleCommands ??= new Set());
}

/** For tests: no command is under way. */
export function forgetConsoleLocks(): void {
  underWay().clear();
}

/**
 * Gives a node of the network one console command, for a user who passed
 * network.node-console there. `nodeId` and `raw` are as the browser sent
 * them.
 *
 * 400 COMMAND_INVALID for what is no command at all, and 404 for a node that
 * is not this network's: neither leaves an entry. Every other outcome has
 * its entry: 400 COMMAND_REFUSED (with the reason), 409 COMMAND_BUSY, 409
 * NODE_OFFLINE, a hint, and a command that was sent.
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

  const mine = `${access.id}:${actorId}`;
  if (underWay().has(mine)) {
    return refuse("busy", new HttpError(409, "Your last command is still waiting for its answer", "COMMAND_BUSY"));
  }
  underWay().add(mine);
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
    const note = consoleNoteFor(command);
    return {
      kind: "lines",
      lines: lines.slice(0, CONSOLE_LINES_MAX).map(sanitizeConsoleLine),
      ...(note ? { note } : {}),
    };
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

/** The command of this entry did not reach CloudNet: the entry says so. Should that fail, it stays as "requested", the safe side. */
async function notSent(entry: string, reason: RefusedFor): Promise<void> {
  try {
    await ProjectLogModel.updateOne({ _id: entry }, { $set: { "details.outcome": "refused", "details.reason": reason } });
  } catch (err) {
    console.warn("[networks] The entry of a console command that was not sent could not be marked:", err);
  }
}
