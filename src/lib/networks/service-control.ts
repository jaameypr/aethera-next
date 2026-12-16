import "server-only";

import { isHostError } from "@/host/errors";
import { HttpError } from "@/lib/api/errors";
import type { ProjectLogAction } from "@/lib/db/models/project-log";
import { CloudnetAnswerError } from "./cloudnet-client";
import { assertWithinChangeLimit } from "./console.service";
import type { NetworkAccess } from "./network-access";
import { nodeOfNetwork, type NetworkNodeRow } from "./network-nodes";
import { getNetworkState, networkChanged, serviceOf } from "./network-state";
import type { ServiceChange } from "./service-changes";
import {
  createService,
  serviceGone,
  serviceNow,
  setLifecycle,
  startIfLeft,
  stopCommandOf,
  taskSituation,
  writeToService,
  type ServiceNow,
} from "./service-client";
import { isSuccessor } from "./service-console";
import { assertStillAllowed, certainlyNotDone, markEntry, writeEntry } from "./service-log";
import { isServiceName, nextNumber, numberOf } from "./service-names";
import { serviceRecord } from "./service-memory";
import { beginStop, isStopping } from "./service-stops";

/**
 * Start, stop and restart of a network's service (#59), for a user who
 * passed network.services there. The name is looked up in this network, and
 * the change goes to the id of the service found: never to its successor.
 *
 * - A stop is the service's own command on its console. A stop of CloudNet's
 *   blocks every other question to its node while it lasts, kills the process
 *   when its time is up, and is answered too late: that one is a second step,
 *   "force", which the user takes when the first is not enough or there is no
 *   command for it.
 * - A restart is that stop, and a start once it has ended (service-stops.ts).
 *   It needs a service that CloudNet keeps when it stops: one that it deletes
 *   then (autoDeleteOnStop) is gone, and is refused.
 * - A static service may be one CloudNet does not know now: it deletes it
 *   when it stops, or the node restarted. Its files are still on its node.
 *   It comes back as the next service of its task, which CloudNet gives the
 *   lowest free number and a node of its choice. So it is started only when
 *   both can be nothing but its own: otherwise another, empty service would
 *   start in its place.
 * - A start of one that has been started sends nothing and is in no log.
 * - One change of a service at a time; and each has one entry in the
 *   network's log, written before it is sent and marked with its end.
 */

export interface ChangeOutcome {
  /**
   * stopping: it was told to, and ends in its own time (ServiceView.stopping).
   * unknown: it was sent, and CloudNet did not say in time how it ended. It is
   * not sent again. already: there was nothing to start; nothing was sent, and
   * the log has no entry.
   */
  outcome: "done" | "stopping" | "unknown" | "already";
  /** The service that was changed: for a start, the one that CloudNet says it started. */
  name: string;
}

const ACTIONS: Record<ServiceChange, ProjectLogAction> = {
  start: "NETWORK_SERVICE_STARTED",
  stop: "NETWORK_SERVICE_STOPPED",
  restart: "NETWORK_SERVICE_RESTARTED",
  force: "NETWORK_SERVICE_STOPPED",
};

declare global {
  var aetheraServiceChanges: Set<string> | undefined;
}

/** Runs `work` unless another change holds one of the keys: then 409 SERVICE_BUSY. */
async function alone<T>(key: string, work: () => Promise<T>): Promise<T> {
  const held = (globalThis.aetheraServiceChanges ??= new Set());
  if (held.has(key)) throw new HttpError(409, "This service is being changed right now", "SERVICE_BUSY");
  held.add(key);
  try {
    return await work();
  } finally {
    held.delete(key);
  }
}

export async function changeNetworkService(
  access: NetworkAccess,
  actorId: string,
  name: string,
  change: ServiceChange,
  /** The uniqueId the user's page shows (findService), as the browser sent it. */
  run?: unknown,
): Promise<ChangeOutcome> {
  if (!isServiceName(name)) throw serviceGone();
  assertWithinChangeLimit(access.id, actorId);
  return alone(`${access.id}/${name}`, async () => {
    const found = await serviceOf(access.id, name);
    if (found) {
      if (isSuccessor(found.service, run)) throw serviceGone();
      const now = await serviceNow(found.nodeId, found.service.uniqueId).catch((err: unknown) => {
        // It ended since the state was read.
        if ((err as { code?: unknown }).code === "SERVICE_GONE") return null;
        throw err;
      });
      if (now) return changeListed(access, actorId, change, now, found.nodeId, found.service.nodeId ?? found.nodeId);
    }
    if (change !== "start") throw serviceGone();
    return startForgotten(access, actorId, name);
  });
}

/** A change of a service that CloudNet has. `asked` is the node that is asked, `home` the one it runs on. */
async function changeListed(
  access: NetworkAccess,
  actorId: string,
  change: ServiceChange,
  now: ServiceNow,
  asked: string,
  home: string,
): Promise<ChangeOutcome> {
  if (change === "restart" && now.autoDelete !== false) {
    throw new HttpError(409, "CloudNet deletes this service when it stops, so it cannot restart it", "SERVICE_NO_RESTART");
  }
  if (change !== "force" && (now.phase === "stopping" || isStopping(access.id, now))) {
    throw new HttpError(409, "This service is stopping already", "SERVICE_STOPPING");
  }
  const { name, uniqueId, startedAt } = now;
  const what = { asked, node: await nodeOfNetwork(access, home), name, task: now.task, static: now.static };
  if (change === "start") {
    if (now.phase !== "stopped" && !now.prepared) return { outcome: "already", name };
    return carryOut(access, actorId, ACTIONS.start, what, async () => {
      await setLifecycle(asked, uniqueId, "start");
      return { outcome: "done", name };
    });
  }

  if (now.phase === "stopped") throw new HttpError(409, "The service does not run", "SERVICE_NOT_RUNNING");
  const order = { networkId: access.id, name, nodeId: asked, uniqueId, startedAt };
  if (change === "force") {
    return carryOut(access, actorId, ACTIONS.force, { ...what, forced: true }, async (entry) => {
      const stop = beginStop({ ...order, restart: false, forced: true }, entry);
      try {
        await setLifecycle(asked, uniqueId, "stop");
      } catch (err) {
        // CloudNet cuts the call after 30 s and goes on: its state says when it has ended.
        if (!isRefusal(err)) return { outcome: "stopping", name };
        stop.takeBack();
        throw err;
      }
      await stop.ended();
      return { outcome: "done", name };
    });
  }
  const command = stopCommandOf(now);
  if (command === null) {
    throw new HttpError(409, "This service takes no command to stop now", "SERVICE_NO_STOP_COMMAND");
  }
  return carryOut(access, actorId, ACTIONS[change], what, async (entry) => {
    const stop = beginStop({ ...order, restart: change === "restart", forced: false }, entry);
    try {
      await writeToService(asked, uniqueId, command);
    } catch (err) {
      // Maybe it got it. Told twice does no harm, so the user may try again.
      stop.takeBack();
      throw err;
    }
    return { outcome: "stopping", name };
  });
}

/** Starts a static service that CloudNet does not know now, as the next service of its task. */
async function startForgotten(access: NetworkAccess, actorId: string, name: string): Promise<ChangeOutcome> {
  const record = await serviceRecord(access.id, name);
  if (!record) throw serviceGone();
  const { nodes } = await getNetworkState(access.id);
  const home = nodes.find((node) => node.id === record.nodeId);
  const asked = home ?? nodes.find((node) => node.connected);
  if (!asked?.connected) throw new HttpError(409, "The node of this service is not connected", "NODE_OFFLINE");

  // Two of one task at once would be given each other's numbers.
  return alone(`${access.id}/task/${record.task}`, async () => {
    const { task, services, clusterNodes } = await taskSituation(asked.id, record.task);
    if (!task?.static) throw serviceGone();
    const back = services.find((one) => one.name === name);
    // CloudNet made it again by itself, since the state was read.
    if (back) return changeListed(access, actorId, "start", await serviceNow(asked.id, back.uniqueId), asked.id, asked.id);

    const taken = services.filter((one) => one.task === task.name).map((one) => one.name);
    const next = nextNumber(task.name, taken);
    const own = numberOf(task.name, name);
    if (next === null || own === null || own.splitter !== task.splitter || own.number !== next) {
      throw new HttpError(409, "CloudNet would start another service of this task first", "SERVICE_NOT_NEXT");
    }
    const possible = task.nodes.length > 0 ? clusterNodes.filter((node) => task.nodes.includes(node)) : clusterNodes;
    // The only node it can come up on must be the one its files are on.
    const certain = possible.length === 1 && (record.nodeId === null || possible[0] === home?.cloudnetNode);
    if (!certain) {
      throw new HttpError(409, "CloudNet may start it on another node, without its files", "SERVICE_OTHER_NODE");
    }

    const node = await nodeOfNetwork(access, asked.id);
    return carryOut(access, actorId, ACTIONS.start, { asked: asked.id, node, name, task: task.name, static: true, created: true }, async () => {
      const made = await createService(asked.id, task.name);
      if (!made) throw new HttpError(409, "CloudNet did not start it: no node takes it now", "SERVICE_NOT_STARTED");
      await startIfLeft(asked.id, made.uniqueId);
      return { outcome: "done", name: made.name };
    });
  });
}

interface What {
  /** The node that is asked. */
  asked: string;
  /** The node it runs on. */
  node: NetworkNodeRow;
  name: string;
  task: string;
  static: boolean;
  created?: true;
  forced?: true;
}

const codeOf = (err: unknown): string | undefined => (err instanceof HttpError || isHostError(err) ? err.code : undefined);

/** Whether a failure says that CloudNet did not do what it was told. */
function isRefusal(err: unknown): boolean {
  const answered = err instanceof CloudnetAnswerError ? err.answered?.status : undefined;
  return certainlyNotDone(codeOf(err)) || (answered !== undefined && answered < 500);
}

/** Sends a change with its entry, and says how it ended. `send` answers with the service that was changed; the entry of one that is stopping is marked when it has. */
async function carryOut(
  access: NetworkAccess,
  actorId: string,
  action: ProjectLogAction,
  { asked, node, name, ...what }: What,
  send: (entry: string) => Promise<ChangeOutcome>,
): Promise<ChangeOutcome> {
  const details = { service: name, ...what, nodeId: node.id, nodeName: node.name };
  const entry = await writeEntry(access, action, actorId, { ...details, result: "requested" });
  let sent = false;
  try {
    await assertStillAllowed(access, actorId, "network.services", asked);
    sent = true;
    const outcome = await send(entry);
    if (outcome.outcome === "done") {
      await markEntry(entry, { result: undefined, ...(outcome.name === name ? {} : { startedAs: outcome.name }) });
    }
    return outcome;
  } catch (err) {
    if (!sent || isRefusal(err)) {
      await markEntry(entry, { result: "refused" });
      throw err;
    }
    console.warn(`[networks] The end of a service's change (${action}) is not known:`, err);
    await markEntry(entry, { result: "unknown" });
    return { outcome: "unknown", name };
  } finally {
    if (sent) networkChanged(access.id);
  }
}
