import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { errorResponse, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { assertServerPermission } from "@/lib/services/server-access";
import { setServerRouting } from "@/lib/routing/server-routing.service";

export const dynamic = "force-dynamic";

/**
 * PUT /api/servers/<id>/routing: `{ mode: "routed", name }` switches the
 * server to a name (or renames it), `{ mode: "port", port }` back to a port.
 */
export const PUT = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    await assertServerPermission(server, session.userId, "server.settings");

    const body = await req.json().catch(() => undefined);
    return Response.json(await setServerRouting(params.id, body, session.userId));
  } catch (error) {
    return errorResponse(error);
  }
});
