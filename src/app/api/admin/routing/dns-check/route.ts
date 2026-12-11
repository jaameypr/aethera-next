import { withPermission } from "@/lib/auth/guards";
import { errorResponse, HttpError } from "@/lib/api/errors";
import { normaliseDomain } from "@/host/rules/routing";
import { checkDns } from "@/lib/routing/dns-check";
import { isPlayersAddress } from "@/lib/nodes/node.service";

export const dynamic = "force-dynamic";

/** POST /api/admin/routing/dns-check — `{ domain, address }`: do the domain's names lead to the address? */
export const POST = withPermission("nodes.manage", async (req) => {
  try {
    const body = (await req.json().catch(() => undefined)) as { domain?: unknown; address?: unknown } | undefined;
    const domain = normaliseDomain(body?.domain);
    if (!domain) throw new HttpError(400, "Not a domain", "DOMAIN_INVALID");
    const address = typeof body?.address === "string" && body.address.trim() ? body.address.trim() : null;
    // Checked as a node's address is: the panel's resolver answers only for what players may connect to.
    if (address !== null && !isPlayersAddress(address)) throw new HttpError(400, "Not a host name or IP address");
    return Response.json(await checkDns(domain, address), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
});
