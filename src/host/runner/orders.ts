import {
  isOrderType,
  openOrder,
  type Answer,
  type OrderType,
} from "../protocol/messages";
import type { Host } from "../types";
import type { StateStore } from "./state";
import { RUNNER_VERSION } from "./version";

/**
 * What the runner does with an order: only one the pinned panel key signed
 * for this node and for a session the runner holds, of the panel's current
 * generation or higher, with an id above the highest it has taken, and only
 * from the fixed list. Anything else is not carried out. The highest id is
 * noted on disk before an order is carried out, so an order is carried out
 * once at most, also across restarts; one that comes again is answered
 * again (or refused), not carried out again.
 */

type Handlers = Record<OrderType, (args: unknown) => Promise<unknown>>;

const REMEMBERED = 1000;

export class OrderHandler {
  private readonly answered = new Map<number, Answer>();
  private readonly handlers: Handlers;

  constructor(
    private readonly ctx: {
      nodeId: string;
      panelPublicKey: string;
      /** The runner's state: the highest generation seen, the highest order id taken. */
      store: StateStore;
      /** Whether an order's session is one of the sessions the runner holds now. */
      ownSession: (id: string) => boolean;
      host: Host;
      log?: (line: string) => void;
    },
  ) {
    this.handlers = {
      "node.version": async () => ({ version: RUNNER_VERSION }),
      "node.capacity": async () => ctx.host.system.capacity(),
    };
  }

  /** The answer to send, or null for an order that is not carried out. */
  async handle(envelope: unknown): Promise<Answer | null> {
    let order;
    try {
      order = openOrder(envelope, this.ctx.panelPublicKey, this.ctx.nodeId);
    } catch (err) {
      this.ctx.log?.(`Refused an order: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const { highestGeneration, lastOrder } = this.ctx.store.state;
    if (order.generation < highestGeneration) {
      this.ctx.log?.(`Refused an order of generation ${order.generation}, lower than ${highestGeneration}`);
      return null;
    }
    if (!this.ctx.ownSession(order.session)) {
      this.ctx.log?.(`Refused order ${order.id}: it is for a session this runner does not hold`);
      return null;
    }
    if (lastOrder && order.generation === lastOrder.generation && order.id <= lastOrder.id) {
      return (
        this.answered.get(order.id) ?? {
          orderId: order.id,
          ok: false,
          error: { code: "ALREADY_TAKEN", message: "This runner took this order before" },
        }
      );
    }

    // Noted before it is carried out (and with nothing awaited between the
    // check above and this): an order is carried out once at most.
    const noted = this.ctx.store.update((s) => ({
      ...s,
      highestGeneration: Math.max(s.highestGeneration, order.generation),
      lastOrder: { generation: order.generation, id: order.id },
    }));
    let answer: Answer;
    try {
      await noted;
    } catch (err) {
      answer = {
        orderId: order.id,
        ok: false,
        error: {
          code: "FAILED",
          message: `The runner could not note the order: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400),
        },
      };
      return answer;
    }

    if (!isOrderType(order.type)) {
      answer = {
        orderId: order.id,
        ok: false,
        error: { code: "UNKNOWN_ORDER", message: `This runner does not take the order "${order.type.slice(0, 64)}"` },
      };
    } else {
      try {
        answer = { orderId: order.id, ok: true, result: await this.handlers[order.type](order.args) };
      } catch (err) {
        answer = {
          orderId: order.id,
          ok: false,
          error: { code: "FAILED", message: (err instanceof Error ? err.message : String(err)).slice(0, 400) },
        };
      }
    }
    this.answered.set(order.id, answer);
    if (this.answered.size > REMEMBERED) this.answered.delete(this.answered.keys().next().value!);
    return answer;
  }
}
