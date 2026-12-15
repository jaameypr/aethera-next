import type { NextRequest } from "next/server";
import { verifyAccessToken } from "@/lib/auth/jwt";
import { getServer } from "@/lib/services/server.service";
import { hostFor } from "@/lib/hosts";
import { canAccessServer } from "@/lib/services/server-access";
import { errorResponse } from "@/lib/api/errors";
import { canonicalParams } from "@/lib/api/object-id";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  segmentData: { params: Promise<Record<string, string>> },
) {
  const token = req.cookies.get("access_token")?.value;
  if (!token) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let userId: string;
  try {
    const payload = await verifyAccessToken(token);
    userId = payload.sub;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = canonicalParams(await segmentData.params);
  const serverId = params.id;

  const server = await getServer(serverId);
  if (!server) {
    return Response.json({ error: "Server not found" }, { status: 404 });
  }
  if (!(await canAccessServer(server, userId))) {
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
}
