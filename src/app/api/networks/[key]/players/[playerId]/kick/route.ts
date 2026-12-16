import { errorResponse } from "@/lib/api/errors";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { kickPlayer } from "@/lib/networks/players.service";
import { CloudnetAnswerError } from "@/lib/networks/cloudnet-client";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/players/<uuid>/kick `{ reason? }` — kicks an
 * online player of this network. Needs network.players. The reason is one
 * plain line of at most 100 characters; none gets a default text. The entry
 * in the network's log is written before the order goes out.
 */
export const POST = withNetwork("network.players", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    return Response.json(await kickPlayer(access, session.userId, params.playerId, body.reason), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (error instanceof CloudnetAnswerError) {
      return Response.json(
        { error: error.message, code: error.code, answered: error.answered },
        { status: error.statusCode, headers: { "Cache-Control": "no-store" } },
      );
    }
    const refused = errorResponse(error);
    refused.headers.set("Cache-Control", "no-store");
    return refused;
  }
});
