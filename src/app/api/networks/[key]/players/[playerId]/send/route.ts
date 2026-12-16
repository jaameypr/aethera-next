import { errorResponse } from "@/lib/api/errors";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";
import { sendPlayer } from "@/lib/networks/players.service";
import { CloudnetAnswerError } from "@/lib/networks/cloudnet-client";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/players/<uuid>/send `{ target }` — sends an
 * online player of this network to one of its servers, by name. Needs
 * network.players. The server must be one of this network's, and running.
 */
export const POST = withNetwork("network.players", async (req, { session, access, params }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    return Response.json(await sendPlayer(access, session.userId, params.playerId, body.target), {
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
