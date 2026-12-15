import { EVENTS_BODY_MAX_BYTES, parseEventBatch } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute, serversOnly } from "@/lib/nodes/gateway";
import { readJson } from "@/lib/nodes/limits";
import { deliverNodeEvents } from "@/lib/nodes/node-events";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/events — what happened to the containers of the node's
 * servers. Each event is checked (protocol/messages.ts) and handed to the
 * panel's event listener, which acts only on servers of this node.
 */
export const POST = runnerRoute(async (req) => {
  // A CloudNet runner has no containers: refused before its body is read.
  const { nodeId } = serversOnly(await authenticateRunner(req));
  const events = parseEventBatch(await readJson(req, EVENTS_BODY_MAX_BYTES));
  deliverNodeEvents(nodeId, events);
  return runnerJson({ ok: true });
});
