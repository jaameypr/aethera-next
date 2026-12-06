import {
  isOrderType,
  openOrder,
  type Answer,
  type OrderType,
} from "../protocol/messages";
import type { Host } from "../types";
import { RUNNER_VERSION } from "./version";

/**
 * What the runner does with an order: only one the pinned panel key signed
 * for this node, of the panel's current generation or higher, and only from
 * the fixed list. Anything else is not carried out. An order that comes
 * again (after a reconnect) is answered again, not carried out again.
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
      highestGeneration: () => number;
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
    if (order.generation < this.ctx.highestGeneration()) {
      this.ctx.log?.(`Refused an order of generation ${order.generation}, lower than ${this.ctx.highestGeneration()}`);
      return null;
    }
    const seen = this.answered.get(order.id);
    if (seen) return seen;

    let answer: Answer;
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
