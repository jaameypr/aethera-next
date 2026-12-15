import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { getServer } from "@/lib/services/server.service";
import { canAccessServer, canStillAccessServer } from "@/lib/services/server-access";
import { sseResponse } from "@/lib/api/sse";
import { subscribeMetrics } from "@/lib/docker/metrics-hub";
import { hostFor } from "@/lib/hosts";

export const dynamic = "force-dynamic";

/**
 * Live CPU and RAM of a server's container.
 *
 *   event: history   samples collected so far, oldest first (sent once)
 *   (message)        one new sample
 *   event: end       no more samples from this container; connect again later
 *
 * A server without a container gets an empty history and "end" rather than an
 * HTTP error, so the client's one reconnect path covers every case: the
 * server is not up yet, its container was replaced, Docker went away.
 */
export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  const server = await getServer(params.id);
  if (!server) {
    return Response.json({ error: "Server not found" }, { status: 404 });
  }
  if (!(await canAccessServer(server, session.userId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const containerId = server.containerId;
  const cpuLimit = server.cpus;

  return sseResponse(req.signal, (channel) => {
    if (!containerId) {
      channel.send("history", []);
      channel.send("end", { reason: "no container" });
      channel.close();
      return;
    }

    const { history, unsubscribe } = subscribeMetrics(
      containerId,
      {
        onFrame: (frame) => channel.send(null, frame),
        onEnd: (reason) => {
          channel.send("end", { reason });
          channel.close();
        },
      },
      cpuLimit,
      hostFor(server),
    );
    channel.onClose(unsubscribe);
    channel.send("history", history);
  }, { allowed: () => canStillAccessServer(params.id, session.userId) });
});
