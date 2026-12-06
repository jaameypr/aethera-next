import { ANSWER_MAX_BYTES, parseAnswer } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { readJson } from "@/lib/nodes/limits";
import { answerOrder } from "@/lib/nodes/outbox";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/answer — what came of an order. Only an answer to an
 * order this node was given is taken, and only one that fits the order.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId } = await authenticateRunner(req);
  const answer = parseAnswer(await readJson(req, ANSWER_MAX_BYTES));
  const outcome = answerOrder(nodeId, answer);
  if (outcome === "unknown") return runnerJson({ error: "No such order" }, 404);
  if (outcome === "malformed") return runnerJson({ error: "The answer does not fit the order" }, 400);
  return runnerJson({ ok: true });
});
