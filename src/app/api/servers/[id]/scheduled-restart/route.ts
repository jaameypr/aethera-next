import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import {
  cancelScheduledRestart,
  scheduleRestart,
} from "@/lib/services/scheduled-restart.service";

/**
 * Plans a restart of the server for later, in place of the one that may be
 * planned already. Body: `at` (ISO time) or `inMinutes`, and optionally
 * `hard`, `announce`, `message`, `locale`.
 */
export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.start");

    const body = (await req.json().catch(() => ({}))) ?? {};
    return Response.json(await scheduleRestart(params.id, session.userId, body));
  } catch (error) {
    return errorResponse(error);
  }
});

/** Takes the planned restart back. */
export const DELETE = withAuth(async (_req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.start");

    await cancelScheduledRestart(params.id);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
});
