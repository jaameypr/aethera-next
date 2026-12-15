import { addNetworkMember, listNetworkMembers } from "@/lib/networks/members.service";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** GET /api/networks/<key>/members — the owner and the members, and whether the user may change them. */
export const GET = withNetwork("network.view", async (_req, { access }) => {
  const list = await listNetworkMembers(access.id);
  return Response.json({ ...list, canManage: access.permissions.has("network.members") }, { headers: NO_STORE });
});

/** POST /api/networks/<key>/members `{ userId, role }` — adds a member. Logged. */
export const POST = withNetwork("network.members", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  const row = await addNetworkMember(access, session.userId, body.userId, body.role);
  return Response.json(row, { status: 201, headers: NO_STORE });
});
