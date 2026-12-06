import { ORDER_HEADER, answerMaxBytes, parseAnswer } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { JSON_BODY_MAX_BYTES, mayBeLarge, readJson, takeLargeBodySlot } from "@/lib/nodes/limits";
import { answerOrder, waitingOrderType } from "@/lib/nodes/outbox";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/answer — what came of an order. Only an answer to an
 * order this node was given is taken, and only one that fits the order.
 *
 * Nothing of the body is read before the order is known: the runner names
 * it in a header, and the order's type says how large its answer may be (a
 * log tail or a text file can be megabytes, anything else is small). A
 * node has at most two large bodies read at once; a third is told to come
 * again (429). Without the header an answer may be small only.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId } = await authenticateRunner(req);

  let max = JSON_BODY_MAX_BYTES;
  let named: number | null = null;
  const header = req.headers.get(ORDER_HEADER);
  if (header !== null) {
    if (!/^[1-9]\d{0,14}$/.test(header)) return runnerJson({ error: "Not an order id" }, 400);
    named = Number(header);
    const type = waitingOrderType(nodeId, named);
    if (!type) return runnerJson({ error: "No such order" }, 404);
    max = answerMaxBytes(type);
  }

  const release = max > JSON_BODY_MAX_BYTES && mayBeLarge(req) ? takeLargeBodySlot(nodeId, "answer") : () => {};
  if (!release) return runnerJson({ error: "Too many large answers at once; send it again shortly" }, 429);

  let body: unknown;
  try {
    body = await readJson(req, max);
  } finally {
    release();
  }

  const answer = parseAnswer(body);
  if (named !== null && answer.orderId !== named) return runnerJson({ error: "The answer is for another order" }, 400);
  const outcome = answerOrder(nodeId, answer);
  if (outcome === "unknown") return runnerJson({ error: "No such order" }, 404);
  if (outcome === "malformed") return runnerJson({ error: "The answer does not fit the order" }, 400);
  return runnerJson({ ok: true });
});
