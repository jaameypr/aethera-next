import { withAuth } from "@/lib/auth/guards";
import { getServer } from "@/lib/services/server.service";
import { hostFor } from "@/lib/hosts";
import { canAccessServer } from "@/lib/services/server-access";
import { errorResponse } from "@/lib/api/errors";

export const dynamic = "force-dynamic";

export const GET = withAuth(async (_req, { session, params }) => {
  const server = await getServer(params.id);
  if (!server) {
    return Response.json({ error: "Server not found" }, { status: 404 });
  }
  if (!(await canAccessServer(server, session.userId))) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  if (!server.containerId || server.status !== "running") {
    return Response.json({ error: "Server is not running" }, { status: 400 });
  }

  const containerId = server.containerId;

  try {
    const metrics = await hostFor(server).containers.metrics(containerId);
    return Response.json({
      ts: new Date(metrics.time).toISOString(),
      cpu: metrics.cpu.percent,
      ramUsed: metrics.memory.usedBytes,
      ramLimit: metrics.memory.limitBytes,
      ramPct: metrics.memory.percent,
    });
  } catch (err) {
    // Docker's own message stays in the log (see errorResponse).
    return errorResponse(err);
  }
});
