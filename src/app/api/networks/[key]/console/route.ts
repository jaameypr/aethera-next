import { errorResponse } from "@/lib/api/errors";
import { CloudnetAnswerError } from "@/lib/networks/cloudnet-client";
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
 * sent. A refusal has its code, and besides it what the page needs to say it
 * in the user's language: the reason of COMMAND_REFUSED, and CloudNet's own
 * status and words of CLOUDNET_ANSWER.
 */
export const POST = withNetwork("network.node-console", async (req, { session, access }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  try {
    return Response.json(await runConsoleCommand(access, session.userId, body.nodeId, body.command), { headers: NO_STORE });
  } catch (error) {
    const more =
      error instanceof CommandRefused
        ? { reason: error.reason }
        : error instanceof CloudnetAnswerError
          ? { answered: error.answered }
          : null;
    if (more) {
      const { message, code, statusCode } = error as CommandRefused | CloudnetAnswerError;
      return Response.json({ error: message, code, ...more }, { status: statusCode, headers: NO_STORE });
    }
    const refused = errorResponse(error);
    refused.headers.set("Cache-Control", "no-store");
    return refused;
  }
});
