import { errorResponse } from "@/lib/api/errors";
import { CommandRefused, runConsoleCommand } from "@/lib/networks/console.service";
import { jsonObject, notAnObject, withNetwork } from "@/lib/networks/route";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * POST /api/networks/<key>/console `{ nodeId, command }` — gives a node of
 * this network one console command, and answers with its lines, a hint for a
 * dialog command, or that its end is not known. Needs network.node-console
 * there (the network's owner and admins), whatever the user's global rights.
 * Every command is in the network's log with its full text, before it is
 * sent.
 */
export const POST = withNetwork("network.node-console", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    return Response.json(await runConsoleCommand(access, session.userId, body.nodeId, body.command), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof CommandRefused) {
      return Response.json(
        { error: error.message, code: error.code, reason: error.reason },
        { status: error.statusCode, headers: NO_STORE },
      );
    }
    const refused = errorResponse(error);
    refused.headers.set("Cache-Control", "no-store");
    return refused;
  }
});
