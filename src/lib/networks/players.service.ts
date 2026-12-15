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
import { assertCloudnetReachable } from "@/lib/nodes/cloudnet.service";
import { consoleCall, readJson } from "./cloudnet-client";
import { sanitizeConsoleLine } from "./console-text";
import { assertWithinChangeLimit } from "./console.service";
import { assertStillHolding, type NetworkAccess } from "./network-access";
import { logNetworkAction } from "./network-log";
import { listNodesOfNetwork } from "./network-nodes";
import { getNetworkState } from "./network-state";
import { nodeOf, playersOnline } from "./state-facts";
import type { NetworkPlayerState, NetworkServiceState, NetworkState } from "./state-types";

/**
 * The players of a network (#62): who is online (from the state the panel
 * keeps), and the two things a manager may do to one: kick them from the
 * network, and send them to a server of it. Both need network.players, and
 * both are in the network's log, with the player's name and the target; the
 * entry is written before anything is sent (no entry, nothing sent). It is
 * set to "refused" when CloudNet certainly did not do it, and to "unknown"
 * when it did not say: then the order is sent to no other node either, as the
 * player may be gone already.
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
  /** How many there are, also those `players` has no room for; null when nobody knows. */
  online: number | null;
  /** The servers a player may be sent to now, with their task. */
  servers: { name: string; task: string }[];
  /** The user may kick and send. */
  canAct: boolean;
}

/** Whether a service takes a player that is sent to it. One on a node that is gone from its cluster runs, if at all, where nobody can be sent to. */
function takesPlayers(service: NetworkServiceState, state: NetworkState): boolean {
  if (service.old || (!state.stale && nodeOf(service, state)?.cloudnetAlive === false)) return false;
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
    online: playersOnline(state),
    servers: state.services
      .filter((service) => takesPlayers(service, state))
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

/** The nodes of the network that are connected now: first those whose CloudNet is there, as far as the state knows. */
async function connectedNodes(access: NetworkAccess, state: NetworkState): Promise<string[]> {
  const silent = new Set(state.nodes.filter((n) => n.cloudnetAlive === false).map((n) => n.id));
  const nodes = await listNodesOfNetwork(access.id);
  return nodes
    .filter((n) => n.state === "active" && n.online)
    .map((n) => n.id)
    .sort((a, b) => Number(silent.has(a)) - Number(silent.has(b)));
}

/**
 * Does one call of the Bridge. The player lives in the whole cluster, so any
 * node of it will do: the first one that is there, once. A node that has got
 * the call may have done it, whatever becomes of its answer, so no other one
 * is asked after that. An answer is whatever CloudNet said, and 404 is the
 * player gone. `beforeSend` runs right before the call.
 */
async function bridgeCall(
  nodes: string[],
  call: { path: string; query: Record<string, string>; body?: unknown },
  beforeSend: () => Promise<void>,
): Promise<RestAnswer> {
  for (const nodeId of nodes) {
    try {
      await assertCloudnetReachable(nodeId);
    } catch (err) {
      if (isHostError(err) && err.code === "HOST_UNREACHABLE") continue;
      throw err;
    }
    await beforeSend();
    return consoleCall(nodeId, { method: "POST", ...call });
  }
  throw noNode();
}

/** How an entry's order ended; best effort: a failure leaves "requested", the safe side. `reason` is what somebody typed, so why it was refused stands beside it. */
async function mark(entry: string, outcome: { outcome: "refused"; refusedFor: RefusedFor } | { outcome: "unknown" }): Promise<void> {
  const set = Object.fromEntries(Object.entries(outcome).map(([name, value]) => [`details.${name}`, value]));
  try {
    await ProjectLogModel.updateOne({ _id: entry }, { $set: set });
  } catch (err) {
    console.warn("[networks] The entry of a player order could not be marked with its end:", err);
  }
}

const markRefused = (entry: string, refusedFor: RefusedFor) => mark(entry, { outcome: "refused", refusedFor });

interface Order {
  action: ProjectLogAction;
  /** The state's answer for this player, checked. */
  player: NetworkPlayerState;
  /** What is in the entry besides the player. */
  details: Record<string, unknown>;
  path: string;
  query: Record<string, string>;
  body?: unknown;
  /** What the player and the target come from. */
  state: NetworkState;
}

export interface PlayerOrderOutcome {
  player: { id: string; name: string };
  /** unknown: it was sent, and nobody said in time what became of it. It is not sent again. */
  outcome: "done" | "unknown";
}

/** Logs an order, sends it, and says how it ended; the player who left meanwhile is 404. */
async function carryOut(access: NetworkAccess, actorId: string, order: Order): Promise<PlayerOrderOutcome> {
  assertWithinChangeLimit(access.id, actorId);
  const player = { id: order.player.uniqueId, name: order.player.name };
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
    const nodes = await connectedNodes(access, order.state);
    const answer = await bridgeCall(nodes, { path: order.path, query: order.query, body: order.body }, async () => {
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
    return { player, outcome: "done" };
  } catch (err) {
    if (err instanceof HttpError && (err.code === "PLAYER_NOT_FOUND" || err.code === "NO_BRIDGE")) throw err;
    const code = err instanceof HttpError || isHostError(err) ? err.code : undefined;
    if (!sent) {
      await markRefused(entry, code === "NETWORK_NOT_FOUND" || code === "NETWORK_FORBIDDEN" ? "access" : "offline");
      throw err;
    }
    if (code !== undefined && NOT_DONE.has(code)) {
      // CloudNet (or the runner) said no: it was not done.
      await markRefused(entry, "node");
      throw err;
    }
    // Anything else (no answer in time, a connection lost) may have gone through.
    console.warn(`[networks] The end of a player order (${order.action}) is not known:`, err);
    await mark(entry, { outcome: "unknown" });
    return { player, outcome: "unknown" };
  }
}

/** Kicks a player from the network. `reason` is as the browser sent it: none or blank gets the default text. */
export async function kickPlayer(
  access: NetworkAccess,
  actorId: string,
  playerId: unknown,
  reason: unknown,
): Promise<PlayerOrderOutcome> {
  let text = KICK_REASON_DEFAULT;
  if (reason !== undefined && reason !== null && !(typeof reason === "string" && reason.trim() === "")) {
    const trimmed = typeof reason === "string" ? reason.trim() : reason;
    const problem = kickReasonProblem(trimmed);
    if (problem) throw new HttpError(400, problem, "BAD_REASON");
    text = trimmed as string;
  }
  const state = await getNetworkState(access.id);
  const player = playerIn(state, playerId);
  return carryOut(access, actorId, {
    state,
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
): Promise<PlayerOrderOutcome & { target: string }> {
  if (typeof target !== "string" || !CLOUDNET_SERVICE_NAME.test(target)) {
    throw new HttpError(400, "Not the name of a server", "BAD_TARGET");
  }
  const state = await getNetworkState(access.id);
  const player = playerIn(state, playerId);
  const service = state.services.find((s) => s.name === target);
  if (!service || service.kind !== "server") {
    throw new HttpError(404, "That server is not in this network", "TARGET_NOT_FOUND");
  }
  if (!takesPlayers(service, state)) {
    throw new HttpError(409, "That server is not running, so nobody can be sent to it", "TARGET_UNAVAILABLE");
  }
  const ended = await carryOut(access, actorId, {
    state,
    action: "NETWORK_PLAYER_SENT",
    player,
    details: { server: service.name, task: service.task },
    path: playerSendPath(player.uniqueId.toLowerCase()),
    query: { target: service.name },
  });
  return { ...ended, target: service.name };
}
