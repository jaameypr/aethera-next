import type { NextRequest } from "next/server";
import { withAuth } from "@/lib/auth/guards";
import { badRequest, errorResponse, forbidden, notFound } from "@/lib/api/errors";
import { getServer } from "@/lib/services/server.service";
import { canAccessServer } from "@/lib/services/server-access";
import { movePreview, moveView, requestMove } from "@/lib/services/server-move.service";

export const dynamic = "force-dynamic";

/** A number for a query value of digits; anything else as it came (refused as no port). */
function portParam(value: string | null): unknown {
  if (value === null) return undefined;
  return /^\d{1,5}$/.test(value) ? Number(value) : value;
}

/**
 * GET /api/servers/<id>/move — the server's latest move, for whoever may see
 * the server. With `?to=<host>[&name=<name>][&port=<port>]` also `preview`:
 * what a move there would give (MovePreview), for who may move the server.
 */
export const GET = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const server = await getServer(params.id);
    if (!server) throw notFound("Server not found");
    if (!(await canAccessServer(server, session.userId))) throw forbidden();
    const query = req.nextUrl.searchParams;
    const to = query.get("to");
    const preview =
      to === null
        ? undefined
        : await movePreview(params.id, to, session.userId, {
            name: query.get("name") ?? undefined,
            port: portParam(query.get("port")),
          });
    return Response.json(
      { move: await moveView(params.id, session.userId), ...(preview ? { preview } : {}) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
});

/**
 * POST /api/servers/<id>/move — `{ to, warnSeconds?, port?, route? }`: moves
 * the server to another host (the project's owner or an admin; only onto a
 * host open to the project), with another game port there when its own is
 * taken. A server reached by name keeps its name on a host that routes, or
 * takes `route.name` there; on any other host it needs `port`. Answers once
 * the move has started.
 */
export const POST = withAuth(async (req: NextRequest, { session, params }) => {
  try {
    const body = await req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("The request body must be an object");
    const { to, warnSeconds, port, route, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length) throw badRequest(`Unknown fields: ${Object.keys(rest).join(", ")}`);
    const move = await requestMove(params.id, to, session.userId, { warnSeconds, port, route });
    return Response.json({ move }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
});
