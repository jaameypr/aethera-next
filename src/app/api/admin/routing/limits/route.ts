import { withPermission } from "@/lib/auth/guards";
import { errorResponse } from "@/lib/api/errors";
import {
  getRouteLimits,
  ROUTE_HOLD_HOURS_MAX,
  ROUTE_QUOTA_MAX,
  setRouteLimits,
} from "@/lib/routing/route-limits";

export const dynamic = "force-dynamic";

const CAPS = { quotaMax: ROUTE_QUOTA_MAX, holdHoursMax: ROUTE_HOLD_HOURS_MAX };

/** GET /api/admin/routing/limits — the route names one project may have per host, and the hours a name given up is held. */
export const GET = withPermission("admin.system", async () => {
  try {
    return Response.json({ ...(await getRouteLimits()), ...CAPS }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/** PATCH /api/admin/routing/limits — `{ quota?, holdHours? }`, whole numbers within the caps (400 ROUTE_LIMIT_INVALID). */
export const PATCH = withPermission("admin.system", async (req, { session }) => {
  try {
    const body: unknown = await req.json();
    return Response.json({ ...(await setRouteLimits(body, session.userId)), ...CAPS });
  } catch (error) {
    return errorResponse(error);
  }
});
