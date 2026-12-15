import { parseStreamPush, STREAM_PUSH_MAX_BYTES } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute, serversOnly } from "@/lib/nodes/gateway";
import { mayBeLarge, readJson, takeLargeBodySlot } from "@/lib/nodes/limits";
import { deliverStream } from "@/lib/nodes/streams";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/stream — lines and samples of the logs and metrics the
 * panel follows on the node. Answers the ids of streams the panel does not
 * know for this node, which the runner then stops.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId } = serversOnly(await authenticateRunner(req));
  // The runner pushes one at a time; at most two large pushes of a node are read at once.
  const release = mayBeLarge(req) ? takeLargeBodySlot(nodeId, "stream") : () => {};
  if (!release) return runnerJson({ error: "Too many pushes at once" }, 429);
  let body: unknown;
  try {
    body = await readJson(req, STREAM_PUSH_MAX_BYTES);
  } finally {
    release();
  }
  return runnerJson({ unknown: deliverStream(nodeId, parseStreamPush(body)) });
});
