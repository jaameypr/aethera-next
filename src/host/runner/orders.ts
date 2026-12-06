import { ANSWER_MAX_BYTES, isOrderType, openOrder, type Answer } from "../protocol/messages";
import type { Host } from "../types";
import { answerError, createHandlers, type AutonomyApi, type Handlers, type RunnerStreamsApi } from "./handlers";
import type { StateStore } from "./state";

/**
 * What the runner does with an order: only one the pinned panel key signed
 * for this node and for a session the runner holds, of the panel's current
 * generation or higher, with an id above the highest it has taken, and only
 * from the fixed list. Anything else is not carried out. The highest id is
 * noted on disk before an order is carried out, so an order is carried out
 * once at most, also across restarts; one that comes again is answered
 * again (or refused), not carried out again. One that comes again while it
 * is still being carried out (the connection dropped and the panel handed it
 * over once more) gets the same answer when it is done.
 */

const REMEMBERED = 1000;

export class OrderHandler {
  private readonly answered = new Map<number, Answer>();
  private readonly running = new Map<number, Promise<Answer>>();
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
      streams?: RunnerStreamsApi;
      autonomy?: AutonomyApi;
      log?: (line: string) => void;
    },
  ) {
    this.handlers = createHandlers({ host: ctx.host, streams: ctx.streams, autonomy: ctx.autonomy });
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
      const running = this.running.get(order.id);
      if (running) return running;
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
    const carried = this.carryOut(order, noted);
    this.running.set(order.id, carried);
    try {
      const answer = await carried;
      this.answered.set(order.id, answer);
      if (this.answered.size > REMEMBERED) this.answered.delete(this.answered.keys().next().value!);
      return answer;
    } finally {
      this.running.delete(order.id);
    }
  }

  private async carryOut(order: { id: number; type: string; args: unknown }, noted: Promise<void>): Promise<Answer> {
    try {
      await noted;
    } catch (err) {
      return {
        orderId: order.id,
        ok: false,
        error: {
          code: "FAILED",
          message: `The runner could not note the order: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400),
        },
      };
    }

    if (!isOrderType(order.type)) {
      return {
        orderId: order.id,
        ok: false,
        error: { code: "UNKNOWN_ORDER", message: `This runner does not take the order "${order.type.slice(0, 64)}"` },
      };
    }
    let answer: Answer;
    try {
      answer = { orderId: order.id, ok: true, result: await this.handlers[order.type](order.args) };
    } catch (err) {
      return { orderId: order.id, ok: false, error: answerError(err) };
    }
    // The panel takes no larger answer: say so instead of sending it.
    if (Buffer.byteLength(JSON.stringify(answer)) > ANSWER_MAX_BYTES) {
      return {
        orderId: order.id,
        ok: false,
        error: { code: "TOO_LARGE", message: "The answer to this order is larger than the panel takes" },
      };
    }
    return answer;
  }
}
