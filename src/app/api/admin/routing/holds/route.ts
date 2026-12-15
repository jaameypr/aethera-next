import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import { listRouteHolds, releaseRouteHold } from "@/lib/routing/route-holds";

export const dynamic = "force-dynamic";

/** GET /api/admin/routing/holds — the route names held for the projects that gave them up, while they last. */
export const GET = withPermission("admin.system", async () => {
  try {
    return Response.json({ holds: await listRouteHolds() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/** DELETE /api/admin/routing/holds — `{ host, name }`: releases that hold, so any project may take the name. */
export const DELETE = withPermission("admin.system", async (req, { session }) => {
  try {
    const body: unknown = await req.json();
    await releaseRouteHold(body, session.userId);
    return Response.json({ released: true });
  } catch (error) {
    return errorResponse(error);
  }
});
