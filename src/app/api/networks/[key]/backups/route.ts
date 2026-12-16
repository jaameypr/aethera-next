import { errorResponse, notFound } from "@/lib/api/errors";
import { listNetworkBackups, setBackupRule } from "@/lib/networks/network-backups.service";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { isServiceName } from "@/lib/networks/service-names";

export const dynamic = "force-dynamic";

/** GET /api/networks/<key>/backups — the backups of all static services, or with `service` of one, and how many are kept. */
export const GET = withNetwork("network.backups", async (req, { access }) => {
  try {
    const service = new URL(req.url).searchParams.get("service");
    if (service !== null && !isServiceName(service)) throw notFound("No such service");
    return Response.json(await listNetworkBackups(access, service ?? undefined), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});

/** PUT `{ keep, days }` — how many backups are kept of each service and for how many days; null is no limit. */
export const PUT = withNetwork("network.settings", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    return Response.json(await setBackupRule(access, session.userId, body));
  } catch (error) {
    return errorResponse(error);
  }
});
