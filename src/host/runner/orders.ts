import type { RunningJobs } from "./jobs";
import { answerMaxBytes, isOrderType, openOrder, type Answer, type OrderType } from "../protocol/messages";
import type { Host } from "../types";
import {
  answerError,
  createHandlers,
  type AutonomyApi,
  type Handlers,
  type RunnerStreamsApi,
  type RunnerTransfersApi,
  type UpdaterApi,
} from "./handlers";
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
/** All answers kept for orders that come again, together. */
const REMEMBERED_BYTES = 16 * 1024 * 1024;
/** A larger answer is not kept whole: only that it was given. */
const REMEMBER_WHOLE_MAX_BYTES = 256 * 1024;

/**
 * Orders that only read: carried out again when one comes again whose
 * answer was not kept (a log tail, a text file). Every large answer is one
 * of these.
 */
const READS = new Set<OrderType>([
  "node.version",
  "node.capacity",
  "node.uptime",
  "containers.inspect",
  "containers.list",
  "containers.listRunningServers",
  "containers.tailLogs",
  "containers.metrics",
  "ports.check",
  "serverDir.size",
  "textFiles.read",
  "textFiles.find",
  "files.tree",
  "files.read",
  "addons.list",
  "backups.analyse",
  "backups.size",
  "backups.running",
  "routing.status",
  "firewall.status",
]);

type Kept = { answer: Answer; bytes: number } | { gone: true; bytes: 0 };

export class OrderHandler {
  private readonly answered = new Map<number, Kept>();
  private answeredBytes = 0;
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
      transfers?: RunnerTransfersApi;
      jobs?: RunningJobs;
      updater?: UpdaterApi;
      log?: (line: string) => void;
    },
  ) {
    this.handlers = createHandlers({
      host: ctx.host,
      streams: ctx.streams,
      autonomy: ctx.autonomy,
      transfers: ctx.transfers,
      jobs: ctx.jobs,
      store: ctx.store,
      updater: ctx.updater,
      log: ctx.log,
    });
  }

  /**
   * Resolves once no order is being carried out (the runner stops: nothing
   * of it is left behind), or after `maxMs`: an order that hangs (a pull
   * that never ends) is not waited for longer.
   */
  async idle(maxMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxMs);
      timer.unref?.();
    });
    const done = (async () => {
      while (this.running.size) await Promise.allSettled([...this.running.values()]);
    })();
    try {
      await Promise.race([done, late]);
    } finally {
      clearTimeout(timer);
    }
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
      const kept = this.answered.get(order.id);
      if (kept && "answer" in kept) return kept.answer;
      if (kept) {
        // Given, but too large to keep: a read is carried out again.
        if (isOrderType(order.type) && READS.has(order.type)) return (await this.carryOut(order, Promise.resolve())).answer;
        return {
          orderId: order.id,
          ok: false,
          error: { code: "ANSWER_GONE", message: "The answer to this order is no longer kept; give the order again" },
        };
      }
      return {
        orderId: order.id,
        ok: false,
        error: { code: "ALREADY_TAKEN", message: "This runner took this order before" },
      };
    }

    // Noted before it is carried out (and with nothing awaited between the
    // check above and this): an order is carried out once at most.
    const noted = this.ctx.store.update((s) => ({
      ...s,
      highestGeneration: Math.max(s.highestGeneration, order.generation),
      lastOrder: { generation: order.generation, id: order.id },
    }));
    const carried = this.carryOut(order, noted);
    this.running.set(order.id, carried.then((done) => done.answer));
    try {
      const { answer, bytes } = await carried;
      this.remember(order.id, answer, bytes);
      return answer;
    } finally {
      this.running.delete(order.id);
    }
  }

  /** For tests: what the kept answers take. */
  rememberedBytes(): number {
    return this.answeredBytes;
  }

  private remember(id: number, answer: Answer, bytes: number): void {
    const kept: Kept = bytes > REMEMBER_WHOLE_MAX_BYTES ? { gone: true, bytes: 0 } : { answer, bytes };
    this.answered.set(id, kept);
    this.answeredBytes += kept.bytes;
    while (this.answered.size > REMEMBERED || this.answeredBytes > REMEMBERED_BYTES) {
      const [oldest, entry] = this.answered.entries().next().value!;
      this.answered.delete(oldest);
      this.answeredBytes -= entry.bytes;
    }
  }

  private async carryOut(
    order: { id: number; type: string; args: unknown },
    noted: Promise<void>,
  ): Promise<{ answer: Answer; bytes: number }> {
    const sized = (answer: Answer) => ({ answer, bytes: Buffer.byteLength(JSON.stringify(answer)) });
    try {
      await noted;
    } catch (err) {
      return sized({
        orderId: order.id,
        ok: false,
        error: {
          code: "FAILED",
          message: `The runner could not note the order: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400),
        },
      });
    }

    if (!isOrderType(order.type)) {
      return sized({
        orderId: order.id,
        ok: false,
        error: { code: "UNKNOWN_ORDER", message: `This runner does not take the order "${order.type.slice(0, 64)}"` },
      });
    }
    const handler = (this.handlers as Partial<Record<OrderType, (args: unknown) => Promise<unknown>>>)[order.type];
    if (!handler) {
      return sized({
        orderId: order.id,
        ok: false,
        error: { code: "UNKNOWN_ORDER", message: `This runner does not take the order "${order.type}"` },
      });
    }
    let answer: Answer;
    try {
      answer = { orderId: order.id, ok: true, result: await handler(order.args) };
    } catch (err) {
      return sized({ orderId: order.id, ok: false, error: answerError(err) });
    }
    // The panel takes no larger answer for this order: say so instead of sending it.
    const done = sized(answer);
    if (done.bytes > answerMaxBytes(order.type)) {
      return sized({
        orderId: order.id,
        ok: false,
        error: { code: "TOO_LARGE", message: "The answer to this order is larger than the panel takes" },
      });
    }
    return done;
  }
}
