import { LONG_POLL_HOLD_MS } from "@/host/protocol/messages";
import { authenticateRunner, runnerJson, runnerRoute } from "@/lib/nodes/gateway";
import { GatewayError, readJson } from "@/lib/nodes/limits";
import { claimConnection, waitForOrders } from "@/lib/nodes/outbox";
import { connected } from "@/lib/nodes/presence";
import { isOpen } from "@/lib/nodes/sessions";

export const dynamic = "force-dynamic";

/**
 * POST /api/runner/orders — long polling, for a way between runner and panel
 * that holds back a stream: the unanswered orders above `after` at once, or
 * as soon as there is one, or none after 25 seconds. One per node: a new
 * one ends the one before with none.
 */
export const POST = runnerRoute(async (req) => {
  const { nodeId, session, role } = await authenticateRunner(req);
  const body = (await readJson(req, 1024)) as { after?: unknown };
  const after = body.after ?? 0;
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) {
    throw new GatewayError(400, "Not an order id");
  }
  // Revoked while the body came: nothing is handed to it.
  if (!isOpen(session)) throw new GatewayError(401, "No session");
  connected(nodeId, role);
  const hold = Math.max(0, Math.min(LONG_POLL_HOLD_MS, session.expiresAt - Date.now()));
  const replaced = new AbortController();
  const release = claimConnection(nodeId, "poll", () => replaced.abort());
  try {
    const orders = await waitForOrders(nodeId, after, hold, AbortSignal.any([req.signal, replaced.signal]));
    // Every order signed for this session: the runner takes no other.
    return runnerJson({ orders: orders.map((o) => o.sealFor(session.id)) });
  } finally {
    release();
  }
});
