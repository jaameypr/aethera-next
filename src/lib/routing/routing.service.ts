import "server-only";

import mongoose from "mongoose";
import { connectDB } from "@/lib/db/connection";
import { NodeModel, type INode } from "@/lib/db/models/node";
import { ProjectLogModel, type ProjectLogAction } from "@/lib/db/models/project-log";
import { getSystemSettings, SystemSettingsModel } from "@/lib/db/models/system-settings";
import { NODES_LOG_KEY } from "@/lib/constants/nodes";
import { HttpError, notFound, RoutedServersError, routingNeedsUpdate } from "@/lib/api/errors";
import { HostError } from "@/host/errors";
import { ROUTING_PROTOCOL } from "@/host/protocol/messages";
import { domainsOverlap, isIdn, normaliseDomain, ROUTER_PORT } from "@/host/rules/routing";
import type { RoutingState } from "@/host/types";
import { hostFor, localHostOff, LOCAL_HOST_ID } from "@/lib/hosts";
import { localNode } from "@/lib/nodes/local-node";
import { isOnline } from "@/lib/nodes/presence";
import { withServerNamesLock } from "@/lib/services/server-folders.service";
import {
  hostRouting,
  lastRoutingState,
  playersDomainOf,
  protocolOf,
  rememberRoutingState,
  syncRoutes,
} from "./routes-sync";
import { PORT_IN_USE } from "@/lib/services/port-check.service";
import { routerPortHeld, routesHeld } from "./server-routing.service";

/**
 * A host's players' domain (hostname routing): setting and clearing it for a
 * node or for the panel's machine, the router's state for the pages, and the
 * admin's restart of a router.
 */

const LOCAL_OFF_TEXT = "This machine's servers are on the node that runs on it: it has no players' domain of its own";

/**
 * Held around every save of a players' domain, of any host: the check against
 * the other hosts' domains and the save are one step, so two domains saved at
 * once cannot both pass it (equal, or one inside the other).
 */
const DOMAINS_LOCK = "players-domains";

async function audit(action: ProjectLogAction, actor: string, details: Record<string, unknown>): Promise<void> {
  await ProjectLogModel.create({ projectKey: NODES_LOG_KEY, action, actor, details });
}

type NodeFacts = Pick<INode, "name" | "state" | "playersDomain" | "runnerProtocol">;

/** The live node (pending or active) of an id; 404 for anything else. Null for the panel's machine. */
async function liveNode(hostId: string): Promise<(NodeFacts & { _id: mongoose.Types.ObjectId }) | null> {
  if (hostId === LOCAL_HOST_ID) return null;
  if (!mongoose.Types.ObjectId.isValid(hostId)) throw notFound("Node not found");
  await connectDB();
  const node = await NodeModel.findOne({ _id: hostId, state: { $in: ["pending", "active"] } })
    .select("name state playersDomain runnerProtocol")
    .lean<NodeFacts & { _id: mongoose.Types.ObjectId }>();
  if (!node) throw notFound("Node not found");
  return node;
}

/** What the admin typed, as a domain; null clears. */
function parseDomain(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (isIdn(value)) throw new HttpError(400, "Enter the domain in its xn-- form", "DOMAIN_IDN");
  const domain = normaliseDomain(value);
  if (!domain) throw new HttpError(400, "Not a domain", "DOMAIN_INVALID");
  return domain;
}

/** Refuses a domain that equals, contains or lies inside another host's (409, DOMAIN_TAKEN). */
async function assertDomainFree(hostId: string, domain: string): Promise<void> {
  const [nodes, system] = await Promise.all([
    NodeModel.find({ state: { $in: ["pending", "active"] }, playersDomain: { $type: "string" } })
      .select("playersDomain")
      .lean<{ _id: mongoose.Types.ObjectId; playersDomain: string }[]>(),
    getSystemSettings(),
  ]);
  const others = nodes.filter((n) => n._id.toString() !== hostId).map((n) => n.playersDomain);
  if (hostId !== LOCAL_HOST_ID && system.playersDomain) others.push(system.playersDomain);
  if (others.some((other) => domainsOverlap(domain, other))) {
    throw new HttpError(409, "Another host has this domain, or one that contains it or lies inside it", "DOMAIN_TAKEN");
  }
}

/** A domain the admin asked for on a host, checked as far as it can be before the save's locks. */
interface DomainRequest {
  domain: string | null;
  local: boolean;
  node: (NodeFacts & { _id: mongoose.Types.ObjectId }) | null;
}

async function domainRequest(hostId: string, value: unknown): Promise<DomainRequest> {
  const domain = parseDomain(value);
  const local = hostId === LOCAL_HOST_ID;
  if (local && localHostOff()) throw new HttpError(409, LOCAL_OFF_TEXT, "LOCAL_HOST_OFF");
  const node = await liveNode(hostId);
  if (node && domain && protocolOf(hostId, node) < ROUTING_PROTOCOL) {
    throw routingNeedsUpdate();
  }
  await connectDB();
  return { domain, local, node };
}

/**
 * What saving the domain would do: how many servers get a new address, or
 * the refusal the save gives. The save runs it under its locks; a preview runs
 * it alone and saves nothing. `before` null with `domain` null: nothing to do.
 */
async function domainChange(
  hostId: string,
  { domain, local, node }: DomainRequest,
): Promise<{ before: string | null; changed: boolean; changedAddresses: number }> {
  const before = local ? (await getSystemSettings()).playersDomain : (node?.playersDomain ?? null);
  if (before === domain && domain === null) return { before, changed: false, changedAddresses: 0 };
  if (domain) await assertDomainFree(hostId, domain);
  // 25565 becomes the router's: not while a move may bring a server of that port of its own here.
  if (domain && !before && (await routerPortHeld(hostId))) {
    throw new HttpError(
      409,
      "A server on its way to this host, or that a move may bring back, has port 25565 of its own: try again once its move has ended",
      PORT_IN_USE,
    );
  }
  // ... nor while CloudNet's proxy on this machine has it.
  if (domain) {
    const cloudnet = await localNode();
    if (cloudnet?.proxyPort === ROUTER_PORT && cloudnet.hosts.includes(hostId)) {
      throw new HttpError(
        409,
        `The proxy of the CloudNet node "${cloudnet.name}" on this machine has port ${ROUTER_PORT}: the router needs it`,
        PORT_IN_USE,
      );
    }
  }
  // Its servers reached by name, those on their way to it, and those a move may bring back.
  const routed = await routesHeld(hostId);
  if (!domain && routed > 0) throw new RoutedServersError(routed);
  return { before, changed: before !== domain, changedAddresses: before !== domain ? routed : 0 };
}

/**
 * What setting the domain of a host would do, without saving it: how many of
 * its servers would get a new address. Refuses what the save refuses, so the
 * page can ask the admin before the save, not tell after it. Whoever may save
 * the domain may ask (nodes.manage).
 */
export async function previewPlayersDomain(
  hostId: string,
  value: unknown,
): Promise<{ domain: string | null; changedAddresses: number }> {
  const request = await domainRequest(hostId, value);
  const { changedAddresses } = await domainChange(hostId, request);
  return { domain: request.domain, changedAddresses };
}

/**
 * Sets (or, with ""/null, clears) the domain players' hostnames of a host are
 * under: a node's, or the panel's machine's for "local". Saved alone among the
 * host's server-name changes, then the host is sent its wish; a failure to
 * send does not undo the save (the next connect sends it again). Clearing sets
 * `routingOffPending`, so the router is turned off even if the host is away.
 */
export async function setPlayersDomain(
  hostId: string,
  value: unknown,
  actorId: string,
): Promise<{ domain: string | null; changedAddresses: number }> {
  const request = await domainRequest(hostId, value);
  const { domain, local, node } = request;

  const saved = await withServerNamesLock(DOMAINS_LOCK, () => withServerNamesLock(hostId, async () => {
    const change = await domainChange(hostId, request);
    if (change.before === null && domain === null) return change;

    const update = domain
      ? { $set: { playersDomain: domain }, $unset: { routingOffPending: 1 as const } }
      : { $unset: { playersDomain: 1 as const }, $set: { routingOffPending: true } };
    try {
      if (local) {
        await SystemSettingsModel.updateOne({ key: "system" }, update, { upsert: true });
      } else {
        const result = await NodeModel.updateOne({ _id: hostId, state: { $in: ["pending", "active"] } }, update);
        if (result.matchedCount === 0) throw notFound("Node not found");
      }
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new HttpError(409, "Another host has this domain", "DOMAIN_TAKEN");
      }
      throw err;
    }
    return change;
  }));

  if (saved.changed) {
    if (node) {
      await audit("NODE_CHANGED", actorId, { nodeId: hostId, nodeName: node.name, playersDomain: domain });
    } else {
      await audit("ROUTING_CHANGED", actorId, { playersDomain: domain });
    }
  }
  // The host is sent its wish (and the off-wish when the domain went away); a failure leaves the save.
  await syncRoutes(hostId, { force: true }).catch((err) =>
    console.warn(`[routing] Sending the routes to host ${hostId} failed:`, err),
  );
  return { domain, changedAddresses: saved.changedAddresses };
}

export interface RouterView {
  domain: string | null;
  routing: "on" | "off" | "needs-update";
  online: boolean;
  state: RoutingState | null;
}

/** How old the last answer of a router may be before the pages ask again. */
const STATE_MAX_AGE_MS = 30_000;

async function isHostOnline(hostId: string): Promise<boolean> {
  if (hostId === LOCAL_HOST_ID) return !localHostOff();
  const node = await liveNode(hostId);
  return node!.state === "active" && isOnline(hostId);
}

/** The router of a host as the pages show it; asks the host when the last answer is old, the host is online and routing is on. */
export async function routerView(hostId: string, options: { maxAgeMs?: number } = {}): Promise<RouterView> {
  const online = await isHostOnline(hostId);
  const [domain, routing] = await Promise.all([playersDomainOf(hostId), hostRouting(hostId)]);
  if (routing === "off") return { domain, routing, online, state: null };

  let last = lastRoutingState(hostId);
  const maxAge = options.maxAgeMs ?? STATE_MAX_AGE_MS;
  if (routing === "on" && online && (!last || Date.now() - last.at > maxAge)) {
    try {
      rememberRoutingState(hostId, await hostFor({ host: hostId }).routing.status());
      last = lastRoutingState(hostId);
    } catch (err) {
      console.warn(`[routing] Asking host ${hostId} for its router's state failed:`, err);
    }
  }
  return { domain, routing, online, state: last?.state ?? null };
}

/** Recreates a host's router from the pinned image: every player on the host is disconnected for a moment. */
export async function restartHostRouter(hostId: string, actorId: string): Promise<RoutingState> {
  if (hostId === LOCAL_HOST_ID && localHostOff()) throw new HttpError(409, LOCAL_OFF_TEXT, "LOCAL_HOST_OFF");
  const node = await liveNode(hostId);
  const routing = await hostRouting(hostId);
  if (routing === "needs-update") {
    throw routingNeedsUpdate();
  }
  if (routing === "off") throw new HttpError(409, "Routing is off on this host", "ROUTING_OFF");
  if (!(await isHostOnline(hostId))) throw new HostError("HOST_UNREACHABLE", "The node cannot be reached right now");

  const who = { host: node ? node.name : LOCAL_HOST_ID, ...(node ? { nodeId: hostId, nodeName: node.name } : {}) };
  let state: RoutingState;
  try {
    state = await hostFor({ host: hostId }).routing.restartRouter();
  } catch (err) {
    // The router is removed before it is made again: a failed restart may have left none.
    await audit("ROUTER_RESTARTED", actorId, {
      ...who,
      result: "failed",
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    }).catch((auditErr) => console.error("[routing] Could not write the audit log:", auditErr));
    throw err;
  }
  rememberRoutingState(hostId, state);
  await audit("ROUTER_RESTARTED", actorId, who);
  return state;
}
