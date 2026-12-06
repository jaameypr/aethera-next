import { EVENT_TYPES } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { GatewayError, readJson } from "@/lib/nodes/limits";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/events — what happened on the node, from a fixed list.
 * The list is empty until servers run on nodes (stage 3): every event is
 * refused.
 */
export const POST = runnerRoute(async (req) => {
  await authenticateRunner(req);
  const body = (await readJson(req)) as { type?: unknown };
  if (typeof body.type !== "string" || !EVENT_TYPES.includes(body.type)) {
    throw new GatewayError(400, "Not an event a node reports");
  }
  return runnerJson({ ok: true });
});
