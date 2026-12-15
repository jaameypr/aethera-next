import "server-only";

import { isHostError } from "@/host/errors";
import {
  CLOUDNET_SERVICE_NAME,
  KICK_REASON_DEFAULT,
  PLAYER_ID,
  kickReasonProblem,
  playerKickPath,
  playerSendPath,
  type RestAnswer,
} from "@/host/protocol/cloudnet";
import { HttpError, INTERNAL_ERROR, INTERNAL_ERROR_TEXT } from "@/lib/api/errors";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { consoleCall, readJson } from "./cloudnet-client";
import { sanitizeConsoleLine } from "./console-text";
import { assertStillHolding, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { listNodesOfNetwork } from "./network-nodes";
import { getNetworkState } from "./network-state";
import type { NetworkPlayerState, NetworkServiceState, NetworkState } from "./state-types";

/**
 * The players of a network (#62): who is online (from the state the panel
 * keeps), and the two things a manager may do to one: kick them from the
 * network, and send them to a server of it. Both need network.players, and
 * both are in the network's log, with the player's name and the target; the
 * entry is written before anything is sent (no entry, nothing sent), and is
 * set to "refused" when CloudNet certainly did not do it.
 *
 * A player is a UUID in checked form that must be in the network's own state
 * (a player of another network, or one who left, is 404 PLAYER_NOT_FOUND and
 * leaves no entry); a target is a server of this network from its state.
 * Without CloudNet's Bridge module there are no players at all (409
 * NO_BRIDGE). Names come from the players and from plugins: text only, and
 * made plain before they go in a log.
 */

/** The players a list shows, at most: the state caps its own count, this is for the page. */
export const PLAYERS_LIST_MAX = 5000;
const NAME_LOG_MAX = 64;

export interface PlayersView {
  bridge: boolean | null;
  stale: boolean;
  readAt: number | null;
  problem: string | null;
  /** null: no Bridge module, or not known yet. */
  players: NetworkPlayerState[] | null;
  /** The servers a player may be sent to now, with their task. */
  servers: { name: string; task: string }[];
  /** The user may kick and send. */
  canAct: boolean;
}

/** Whether a service takes a player that is sent to it. */
function takesPlayers(service: NetworkServiceState): boolean {
  return service.kind === "server" && (service.phase === "running" || service.phase === "inRound");
}

export async function playersView(access: NetworkAccess): Promise<PlayersView> {
  const state = await getNetworkState(access.id);
  return {
    bridge: state.bridge,
    stale: state.stale,
    readAt: state.readAt,
    problem: state.problem,
    // Field by field: what CloudNet says of a player also holds their IP address, which goes no further.
    players:
      state.players === null
        ? null
        : state.players.slice(0, PLAYERS_LIST_MAX).map((p) => ({
            uniqueId: p.uniqueId,
            name: p.name,
            proxy: p.proxy,
            server: p.server,
            onlineSince: p.onlineSince,
          })),
    servers: state.services
      .filter(takesPlayers)
      .map((s) => ({ name: s.name, task: s.task }))
      .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
    canAct: access.permissions.has("network.players"),
  };
}

const noPlayer = () => new HttpError(404, "That player is not online in this network", "PLAYER_NOT_FOUND");
const noNode = () => new HttpError(409, "No node of the network is connected: nothing was sent", "NODE_OFFLINE");

/** Failures after which CloudNet certainly did not do it: its own error, or the runner's or its login's refusal. */
const NOT_DONE = new Set(["CLOUDNET_ANSWER", "RUNNER_TOO_OLD", "REFUSED", "REST_AUTH_FAILED", "WRONG_ROLE"]);

type RefusedFor = "gone" | "node" | "offline" | "access";

/** The player of this network that is online now, from its state. */
function playerIn(state: NetworkState, playerId: unknown): NetworkPlayerState {
  if (typeof playerId !== "string" || !PLAYER_ID.test(playerId.toLowerCase())) {
    throw new HttpError(400, "Not the id of a player", "BAD_PLAYER");
  }
  if (state.bridge === false || state.players === null) {
    throw new HttpError(409, "CloudNet's Bridge module is not installed: there are no players to act on", "NO_BRIDGE");
  }
  const id = playerId.toLowerCase();
  const player = state.players.find((p) => p.uniqueId.toLowerCase() === id);
  if (!player) throw noPlayer();
  return player;
}

/** The nodes of the network that are connected now, in a fixed order. */
async function connectedNodes(access: NetworkAccess): Promise<string[]> {
  const nodes = await listNodesOfNetwork(access.id);
  return nodes.filter((n) => n.state === "active" && n.online).map((n) => n.id);
}

/**
 * Does one call of the Bridge: on the first node that answers. The player
 * lives in the whole cluster, so any node of it will do; one that cannot be
 * reached is passed over. An answer is whatever CloudNet said, and 404 is the
 * player gone. `beforeSend` runs right before each try.
 */
async function bridgeCall(
  access: NetworkAccess,
  call: { path: string; query: Record<string, string>; body?: unknown },
  beforeSend: () => Promise<void>,
): Promise<RestAnswer> {
  const nodes = await connectedNodes(access);
  if (nodes.length === 0) throw noNode();
  let last: unknown;
  for (const nodeId of nodes) {
    await beforeSend();
    try {
      return await consoleCall(nodeId, { method: "POST", ...call });
    } catch (err) {
      if (isHostError(err) && err.code === "HOST_UNREACHABLE") {
        last = err;
        continue;
      }
      throw err;
    }
  }
  throw last ?? noNode();
}

/** Why an entry's order did not go out or was not done; best effort: a failure leaves "requested", the safe side. */
async function markRefused(entry: string, reason: RefusedFor): Promise<void> {
  try {
    await ProjectLogModel.updateOne({ _id: entry }, { $set: { "details.outcome": "refused", "details.reason": reason } });
  } catch (err) {
    console.warn("[networks] The entry of a player order that was not done could not be marked:", err);
  }
}

interface Order {
  action: ProjectLogAction;
  /** The state's answer for this player, checked. */
  player: NetworkPlayerState;
  /** What is in the entry besides the player. */
  details: Record<string, unknown>;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

/** Logs an order, sends it, and says how it ended; the player who left meanwhile is 404. */
async function carryOut(access: NetworkAccess, actorId: string, order: Order): Promise<{ player: { id: string; name: string } }> {
  const name = sanitizeConsoleLine(order.player.name).slice(0, NAME_LOG_MAX);
  let entry: string;
  try {
    entry = await logNetworkAction(access.id, order.action, actorId, {
      networkId: access.id,
      networkKey: access.key,
      networkName: access.name,
      playerId: order.player.uniqueId,
      playerName: name,
      ...order.details,
      outcome: "requested",
    });
  } catch (err) {
    console.error("[networks] A player order could not be logged, so it was not sent:", err);
    throw new HttpError(500, INTERNAL_ERROR_TEXT, INTERNAL_ERROR);
  }
  let sent = false;
  try {
    const answer = await bridgeCall(access, { path: order.path, query: order.query, body: order.body }, async () => {
      sent = false;
      // The right is asked for again, now: the route looked some moments ago.
      await assertStillHolding(access.id, actorId, "network.players");
      sent = true;
    });
    // A 404 with no body at all is a CloudNet without the Bridge module: it has no /player routes.
    if (answer.status === 404 && answer.body.trim() === "") {
      await markRefused(entry, "node");
      throw new HttpError(409, "CloudNet's Bridge module is not installed: there are no players to act on", "NO_BRIDGE");
    }
    if (answer.status === 404) {
      await markRefused(entry, "gone");
      throw noPlayer();
    }
    // Throws CloudNet's own words for any other failure.
    if (answer.status < 200 || answer.status > 299) readJson(answer);
    return { player: { id: order.player.uniqueId, name: order.player.name } };
  } catch (err) {
    if (err instanceof HttpError && (err.code === "PLAYER_NOT_FOUND" || err.code === "NO_BRIDGE")) throw err;
    const code = err instanceof HttpError || isHostError(err) ? err.code : undefined;
    if (!sent || code === "HOST_UNREACHABLE" || code === "NODE_OFFLINE") {
      await markRefused(entry, code === "NETWORK_NOT_FOUND" || code === "NETWORK_FORBIDDEN" ? "access" : "offline");
    } else if (code !== undefined && NOT_DONE.has(code)) {
      // CloudNet (or the runner) said no: it was not done.
      await markRefused(entry, "node");
    }
    // Anything else (no answer in time, a connection lost) may have gone through: the entry stays.
    throw err;
  }
}

/** Kicks a player from the network. `reason` is as the browser sent it: none or blank gets the default text. */
export async function kickPlayer(
  access: NetworkAccess,
  actorId: string,
  playerId: unknown,
  reason: unknown,
): Promise<{ player: { id: string; name: string } }> {
  let text = KICK_REASON_DEFAULT;
  if (reason !== undefined && reason !== null && !(typeof reason === "string" && reason.trim() === "")) {
    const trimmed = typeof reason === "string" ? reason.trim() : reason;
    const problem = kickReasonProblem(trimmed);
    if (problem) throw new HttpError(400, problem, "BAD_REASON");
    text = trimmed as string;
  }
  const player = playerIn(await getNetworkState(access.id), playerId);
  return carryOut(access, actorId, {
    action: "NETWORK_PLAYER_KICKED",
    player,
    details: { reason: text, reasonGiven: text !== KICK_REASON_DEFAULT },
    path: playerKickPath(player.uniqueId.toLowerCase()),
    query: {},
    body: { kickMessage: text },
  });
}

/** Sends a player to a server of this network, by the server's name from its state. */
export async function sendPlayer(
  access: NetworkAccess,
  actorId: string,
  playerId: unknown,
  target: unknown,
): Promise<{ player: { id: string; name: string }; target: string }> {
  if (typeof target !== "string" || !CLOUDNET_SERVICE_NAME.test(target)) {
    throw new HttpError(400, "Not the name of a server", "BAD_TARGET");
  }
  const state = await getNetworkState(access.id);
  const player = playerIn(state, playerId);
  const service = state.services.find((s) => s.name === target);
  if (!service || service.kind !== "server") {
    throw new HttpError(404, "That server is not in this network", "TARGET_NOT_FOUND");
  }
  if (!takesPlayers(service)) {
    throw new HttpError(409, "That server is not running, so nobody can be sent to it", "TARGET_UNAVAILABLE");
  }
  await carryOut(access, actorId, {
    action: "NETWORK_PLAYER_SENT",
    player,
    details: { server: service.name, task: service.task },
    path: playerSendPath(player.uniqueId.toLowerCase()),
    query: { target: service.name },
  });
  return { player: { id: player.uniqueId, name: player.name }, target: service.name };
}
