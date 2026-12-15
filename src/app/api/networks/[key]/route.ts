import { deleteNetwork } from "@/lib/networks/delete-network";
import { networkView } from "@/lib/networks/network-access";
import { updateNetwork } from "@/lib/networks/network.service";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** GET /api/networks/<key> — the network, the user's role and permissions in it, and its owner. Never its cluster id. */
export const GET = withNetwork("network.view", async (_req, { access }) => {
  return Response.json(await networkView(access), { headers: NO_STORE });
});

/** PATCH /api/networks/<key> `{ name?, description? }` — renames the network or describes it again. Logged. */
export const PATCH = withNetwork("network.settings", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  await updateNetwork(access.id, session.userId, { name: body.name, description: body.description });
  return Response.json(await networkView(access), { headers: NO_STORE });
});

/** DELETE /api/networks/<key> `{ confirm }` (its name) — deletes the network: its owner, once no node is in it. Logged. */
export const DELETE = withNetwork("network.settings", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  await deleteNetwork(access, session.userId, body.confirm);
  return Response.json({ ok: true }, { headers: NO_STORE });
});
