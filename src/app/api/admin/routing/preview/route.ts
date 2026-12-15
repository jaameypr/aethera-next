import { withPermission } from "@/lib/auth/guards";
import { badRequest, errorResponse } from "@/lib/api/errors";
import { requestedId } from "@/lib/api/object-id";
import { previewPlayersDomain } from "@/lib/routing/routing.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/routing/preview — `{ host, playersDomain }`: what saving the
 * players' domain of a host ("local" or a node's id) would do, without saving
 * it: `{ domain, changedAddresses }`, or the refusal the save would give. The
 * same permission as the saves (PATCH /api/admin/routing, PATCH /api/nodes/<id>).
 */
export const POST = withPermission("nodes.manage", async (req) => {
  try {
    const body = (await req.json().catch(() => undefined)) as { host?: unknown; playersDomain?: unknown } | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || !("playersDomain" in body)) {
      throw badRequest("Not a change");
    }
    if (typeof body.host !== "string" || body.host.length > 64) throw badRequest("Not a host");
    return Response.json(await previewPlayersDomain(requestedId(body.host), body.playersDomain), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return errorResponse(error);
  }
});
