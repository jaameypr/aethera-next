import { sseResponse } from "@/lib/api/sse";
import { authenticateRunner, runnerRoute } from "@/lib/nodes/gateway";
import { readJson } from "@/lib/nodes/limits";
import { claimConnection, onDrop, pendingOrders, subscribe } from "@/lib/nodes/outbox";
import { connected } from "@/lib/nodes/presence";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/channel — the event stream of orders. Opened by the
 * runner (a POST, so no proxy caches it); every unanswered order first, then
 * each new one as it is given. It ends when the session runs out, the node
 * is revoked, or the node opens another one (one per node); the runner opens
 * it again with its next session.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId, session } = await authenticateRunner(req);
  await readJson(req, 1024);

  return sseResponse(req.signal, (channel) => {
    for (const order of pendingOrders(nodeId)) channel.send("order", order.envelope);
    const stopOrders = subscribe(nodeId, (order) => channel.send("order", order.envelope));
    const stopDrop = onDrop(nodeId, () => channel.close());
    const release = claimConnection(nodeId, "stream", () => channel.close());
    const expiry = setTimeout(() => channel.close(), Math.max(0, session.expiresAt - Date.now()));
    channel.onClose(() => {
      stopOrders();
      stopDrop();
      release();
      clearTimeout(expiry);
    });
    connected(nodeId);
  });
});
