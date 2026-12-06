import { parseStreamPush, STREAM_PUSH_MAX_BYTES } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { readJson } from "@/lib/nodes/limits";
import { deliverStream } from "@/lib/nodes/streams";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/stream — lines and samples of the logs and metrics the
 * panel follows on the node. Answers the ids of streams the panel does not
 * know for this node, which the runner then stops.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId } = await authenticateRunner(req);
  const push = parseStreamPush(await readJson(req, STREAM_PUSH_MAX_BYTES));
  return runnerJson({ unknown: deliverStream(nodeId, push) });
});
