import { jsonObject, notAnObject } from "@/lib/networks/route";
import { runServiceCommand } from "@/lib/networks/service-console";
import { withService } from "@/lib/networks/service-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/networks/<key>/services/<name>/command `{ command, run? }` —
 * writes one line to the console of one service of this network, and to
 * nothing else (`run` as for a lifecycle change).
 * Needs network.console. Every command is in the network's log with its full
 * text, before it is sent. What it answers shows in the service's log.
 */
export const POST = withService("network.console", async (req, { session, access, name }) => {
  const body = await jsonObject(req);
  if (!body) return notAnObject();
  return Response.json(await runServiceCommand(access, session.userId, name, body.command, body.run));
});
