import { ORDER_MAX_CHARS } from "@/host/protocol/messages";
import { sseResponse } from "@/lib/api/sse";
import { authenticateRunner, runnerRoute } from "@/lib/nodes/gateway";
import { GatewayError, readJson } from "@/lib/nodes/limits";
import { claimConnection, onDrop, pendingOrders, subscribe } from "@/lib/nodes/outbox";
import { connected } from "@/lib/nodes/presence";
import { isOpen } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * What the stream holds back for a runner that reads slower than orders
 * come, at most: four of the largest orders as they travel (the order, its
 * signature and the event around it). A browser's stream holds back far
 * less, and one order may be larger than that. A runner further behind has
 * its stream ended; the next one it opens carries every unanswered order.
 */
const ORDER_BACKLOG_BYTES = 4 * (ORDER_MAX_CHARS + 64 * 1024);

/**
 * POST /api/runner/channel — the event stream of orders. Opened by the
 * runner (a POST, so no proxy caches it); every unanswered order first, then
 * each new one as it is given. It ends when the session runs out, the node
 * is revoked, or the node opens another one (one per node); the runner opens
 * it again with its next session.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId, session, role } = await authenticateRunner(req);
  await readJson(req, 1024);
  // Revoked while the body came: nothing is handed to it.
  if (!isOpen(session)) throw new GatewayError(401, "No session");

  return sseResponse(req.signal, (channel) => {
    if (!isOpen(session)) return channel.close();
    // Every order signed for this session: the runner takes no other.
    for (const order of pendingOrders(nodeId)) channel.send("order", order.sealFor(session.id));
    const stopOrders = subscribe(nodeId, (order) => channel.send("order", order.sealFor(session.id)));
    const stopDrop = onDrop(nodeId, () => channel.close());
    const release = claimConnection(nodeId, "stream", () => channel.close());
    const expiry = setTimeout(() => channel.close(), Math.max(0, session.expiresAt - Date.now()));
    channel.onClose(() => {
      stopOrders();
      stopDrop();
      release();
      clearTimeout(expiry);
    });
    connected(nodeId, role);
  }, { backlogBytes: ORDER_BACKLOG_BYTES });
});
