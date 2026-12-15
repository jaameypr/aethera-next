import { withAuth, withPermission } from "@/lib/auth/guards";
import { connectDB } from "@/lib/db/connection";
import { UserModel } from "@/lib/db/models/user";
import { checkPermission } from "@/lib/services/permission-check";
import { networksOpenTo } from "@/lib/networks/network-access";
import { createNetwork } from "@/lib/networks/network.service";
import { jsonObject, notAnObject } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/networks — the networks the user owns or is a member of, with the
 * user's role in each, and whether the user may create one. Only the user's
 * own: a global admin sees no network it is not in.
 */
export const GET = withAuth(async (_req, { session }) => {
  await connectDB();
  if (!(await UserModel.exists({ _id: session.userId }))) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const [networks, canCreate] = await Promise.all([
    networksOpenTo(session.userId),
    checkPermission(session.userId, "networks.create"),
  ]);
  return Response.json({ networks, canCreate }, { headers: NO_STORE });
});

/**
 * POST /api/networks `{ name, key, description? }` — makes a network; the
 * user becomes its owner. 400 for a bad name, key or description, 409
 * NETWORK_KEY_TAKEN for a key that is taken.
 */
export const POST = withPermission("networks.create", async (req, { session }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  const row = await createNetwork(body.name as string, body.key as string, session.userId, body.description ?? "");
  return Response.json({ key: row.key }, { status: 201, headers: NO_STORE });
});
