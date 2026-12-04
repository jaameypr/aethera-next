import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { listServers } from "@/lib/services/server.service";

/**
 * The current status of each server in a project, by server id.
 *
 * Polled by the project page to keep its server list current. Read from the
 * database, which the Docker event listener and the periodic status sync keep
 * in line with the containers, so this costs no Docker calls.
 */
export const GET = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    const servers = await listServers(params.key, session.userId);

    const statuses: Record<string, string> = {};
    for (const server of servers) statuses[server._id.toString()] = server.status;

    return Response.json({ statuses }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
