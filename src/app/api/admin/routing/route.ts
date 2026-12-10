import { withPermission } from "@/lib/auth/guards";
import { badRequest, errorResponse } from "@/lib/api/errors";
import { localHostOff, LOCAL_HOST_ID } from "@/lib/hosts";
import { routerView, setPlayersDomain } from "@/lib/routing/routing.service";

export const dynamic = "force-dynamic";

/** GET /api/admin/routing — the players' domain of the panel's machine and the state of its router. */
export const GET = withPermission("nodes.manage", async () => {
  try {
    const view = await routerView(LOCAL_HOST_ID);
    return Response.json({ ...view, localHostOff: localHostOff() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/** PATCH /api/admin/routing — `{ playersDomain }` of the panel's machine ("" or null clears it). */
export const PATCH = withPermission("nodes.manage", async (req, { session }) => {
  try {
    const body = (await req.json().catch(() => undefined)) as { playersDomain?: unknown } | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || !("playersDomain" in body)) {
      throw badRequest("Not a change");
    }
    return Response.json(await setPlayersDomain(LOCAL_HOST_ID, body.playersDomain, session.userId));
  } catch (error) {
    return errorResponse(error);
  }
});
