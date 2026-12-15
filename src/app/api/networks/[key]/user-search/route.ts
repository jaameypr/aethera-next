import { findUsersToAdd } from "@/lib/networks/members.service";
import { withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

/**
 * GET /api/networks/<key>/user-search?q= — accounts whose name holds `q`, for
 * who may add members (`network.members`) to find the one to add.
 */
export const GET = withNetwork("network.members", async (req, { session, access }) => {
  const users = await findUsersToAdd(access.id, session.userId, req.nextUrl.searchParams.get("q"));
  return Response.json({ users }, { headers: { "Cache-Control": "no-store" } });
});
