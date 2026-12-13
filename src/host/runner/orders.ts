import type { RunningJobs } from "./jobs";
import type { Host } from "../types";
import {
  createHandlers,
  type AutonomyApi,
  type RunnerStreamsApi,
  type RunnerTransfersApi,
  type UpdaterApi,
} from "./handlers";
import { OrderHandler as RoleOrderHandler } from "./order-handler";
import type { StateStore } from "./state";

export type { OrderFn, OrderHandlerContext, RoleHandlers } from "./order-handler";

/**
 * The order handler of a servers runner: the one of order-handler.ts with
 * the role "servers" and the functions of handlers.ts, which call the host
 * interface on the node's host behind the guard (guard.ts). It takes every
 * order but the CloudNet orders, and answers those WRONG_ROLE.
 */
export class OrderHandler extends RoleOrderHandler {
  constructor(ctx: {
    nodeId: string;
    panelPublicKey: string;
    /** The runner's state: the highest generation seen, the highest order id taken. */
    store: StateStore;
    /** Whether an order's session is one of the sessions the runner holds now. */
    ownSession: (id: string) => boolean;
    host: Host;
    streams?: RunnerStreamsApi;
    autonomy?: AutonomyApi;
    transfers?: RunnerTransfersApi;
    jobs?: RunningJobs;
    updater?: UpdaterApi;
    log?: (line: string) => void;
  }) {
    super({
      nodeId: ctx.nodeId,
      panelPublicKey: ctx.panelPublicKey,
      store: ctx.store,
      ownSession: ctx.ownSession,
      role: "servers",
      handlers: createHandlers({
        host: ctx.host,
        streams: ctx.streams,
        autonomy: ctx.autonomy,
        transfers: ctx.transfers,
        jobs: ctx.jobs,
        store: ctx.store,
        updater: ctx.updater,
        log: ctx.log,
      }),
      log: ctx.log,
    });
  }
}
