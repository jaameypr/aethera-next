import { removeNetworkMember, setNetworkMemberRole } from "@/lib/networks/members.service";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** PATCH /api/networks/<key>/members/<userId> `{ role }` — gives a member another role. Logged when it differs. */
export const PATCH = withNetwork<{ key: string; userId: string }>("network.members", async (req, { session, params, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  const row = await setNetworkMemberRole(access, session.userId, params.userId, body.role);
  return Response.json(row, { headers: NO_STORE });
});

/** DELETE /api/networks/<key>/members/<userId> — removes a member (an admin may remove itself). Logged. */
export const DELETE = withNetwork<{ key: string; userId: string }>("network.members", async (_req, { session, params, access }) => {
  await removeNetworkMember(access, session.userId, params.userId);
  return new Response(null, { status: 204, headers: NO_STORE });
});
